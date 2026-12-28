// map.js — Leaflet map init + flown/planned track rendering. Needs util.js.
// ---- map ----
const map=L.map("map",{zoomControl:true,attributionControl:false}).setView([39,-98],4);
const esriRef=()=>L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",{maxZoom:16});
const basemaps={
  "Dark": L.layerGroup([
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",{maxZoom:16}),
    esriRef(),
  ]),
  "Satellite": L.layerGroup([
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",{maxZoom:18}),
    esriRef(),
  ]),
  "OSM": L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19}),
};
basemaps["Dark"].addTo(map);
L.control.layers(basemaps,null,{position:"topright"}).addTo(map);
layer=L.layerGroup().addTo(map);
/* Collapse the track to ONE entry per unique clock (timestamps are minute-quantized
   with several sub-samples sharing a clock). This both de-noises the path and lets us
   compute ground speed / vertical speed correctly: distance and altitude are accumulated
   to the last sample of each minute, then differenced across real elapsed time. */
function reduceTrack(flight){
  const af=altFactor(flight.trackList||[]);
  const raw=(flight.trackList||[]).filter(p=>p&&p.latitude!=null&&p.longitude!=null)
    .map(p=>({lat:p.latitude,lon:p.longitude,clock:p.clock,heading:p.heading,
      alt:p.altitude==null?null:Math.round(p.altitude*af),
      oatC:p.oatC,windKt:p.windKt,windDir:p.windDir,asKt:p.asKt,gsKt:p.gsKt}))
    .sort((a,b)=>(a.clock||0)-(b.clock||0));
  // cumulative distance over the full-resolution samples
  let cum=0; const byClock=new Map();
  for(let i=0;i<raw.length;i++){
    if(i>0) cum+=haversine(raw[i-1],raw[i]);
    raw[i].cum=cum;
    byClock.set(raw[i].clock,raw[i]);   // keep last sample of each minute
  }
  const pts=[...byClock.values()].sort((a,b)=>a.clock-b.clock);
  /* Per-minute ground speed (kt) and vertical speed (fpm).
     gsKt is FLIFO's own ground-speed reading, recorded per minute by the uplink —
     prefer it. The differentiated value is only a fallback: it's the same quantity
     (displacement over the ground per unit time — wind never enters it, so it is
     ground speed, not airspeed) and it tracks FLIFO to within ~1 kt, but it
     inherits any timing error in the position samples. Older flights and taxi
     minutes have no gsKt, so the fallback stays. */
  for(let i=0;i<pts.length;i++){
    if(i===0){pts[i].gs=pts[i].gsKt!=null?Math.round(pts[i].gsKt):null;
      pts[i].as=pts[i].asKt!=null?Math.round(pts[i].asKt):null; pts[i].vs=null; continue;}
    const dt=pts[i].clock-pts[i-1].clock;             // seconds
    pts[i].gsCalc = dt>0 ? Math.round((pts[i].cum-pts[i-1].cum)/(dt/3600)) : null;
    pts[i].gs = pts[i].gsKt!=null ? Math.round(pts[i].gsKt) : pts[i].gsCalc;
    /* Airspeed: prefer FLIFO's own reading. When it sends its "0" sentinel no asKt
       is recorded for that minute, so derive TAS from the wind triangle as a
       fallback. That needs the course over the ground (bearing between fixes), NOT
       the reported heading — the nose points off-course by the drift angle. */
    const tri=windTriangle(pts[i].gs,bearing(pts[i-1],pts[i]),pts[i].windKt,windDirDeg(pts[i].windDir));
    pts[i].asCalc = tri ? Math.round(tri.tas) : null;
    pts[i].as = pts[i].asKt!=null ? Math.round(pts[i].asKt) : pts[i].asCalc;
    pts[i].vs = (dt>0 && pts[i].alt!=null && pts[i-1].alt!=null)
      ? Math.round((pts[i].alt-pts[i-1].alt)/(dt/60)) : null;
  }
  return {pts,total:cum};
}

function renderTrack(flight){
  const {pts,total}=reduceTrack(flight);
  if(!pts.length){ setStatus("err","Flight has no track points"); return; }
  layer.clearLayers();

  // planned route (planList is [lon,lat] pairs) — drawn faint+dashed beneath the flown track
  const plan=unwrap((flight.planList||[]).filter(c=>Array.isArray(c)&&c.length>=2).map(c=>[c[1],c[0]]));
  if(plan.length>1){
    L.polyline(plan,{color:"#6b8299",weight:2,opacity:.55,dashArray:"6 7"}).addTo(layer);
    L.circleMarker(plan.at(-1),{radius:4,color:"#6b8299",fillColor:"#0a0e14",fillOpacity:1,weight:2})
      .bindPopup("Destination (planned)").addTo(layer);
  }

  // unwrapped flown-track coordinates (continuous across the antimeridian)
  let flown=unwrap(pts.map(p=>[p.lat,p.lon]));
  // Keep flown on the same ±360° wrap copy as plan so trans-Pacific tracks never split across the map.
  if(plan.length && flown.length){
    const refLon=plan.reduce((s,c)=>s+c[1],0)/plan.length;
    const shift=Math.round((refLon-flown[0][1])/360)*360;
    if(shift) flown=flown.map(([la,lo])=>[la,lo+shift]);
  }
  for(let i=0;i<pts.length-1;i++){
    L.polyline([flown[i],flown[i+1]],{color:altColor(pts[i+1].alt),weight:3,opacity:.9}).addTo(layer);
  }
  const latlngs=flown.slice();

  const step=Math.max(1,Math.floor(pts.length/70));
  pts.forEach((p,i)=>{ if(i%step!==0 && i!==pts.length-1) return;
    L.circleMarker(flown[i],{radius:2.4,color:altColor(p.alt),fillOpacity:1,weight:0})
      .bindPopup(`Alt ${p.alt?.toLocaleString()??"—"} ft · GS ${p.gs??"—"} kt<br>HDG ${p.heading??"—"}° · ${hhmm(p.clock)}`)
      .addTo(layer);
  });

  const start=pts[0],last=pts.at(-1);
  L.marker(flown[0],{icon:L.divIcon({className:"",html:'<div style="font-size:15px">◉</div>',iconSize:[15,15]})})
    .bindPopup("Track start").addTo(layer);
  const PS=30;   // icon box; anchor at its centre so the plane sits exactly on the position
  L.marker(flown.at(-1),{icon:L.divIcon({className:"plane-marker",
    html:`<div class="plane-rot" style="transform:rotate(${last.heading||0}deg)">${PLANE_SVG}</div>`,
    iconSize:[PS,PS],iconAnchor:[PS/2,PS/2]})})
    .bindPopup(`<b>Current position</b><br>${last.lat.toFixed(2)}, ${last.lon.toFixed(2)} · HDG ${last.heading??"—"}°`).addTo(layer);

  if(!renderTrack._fitted){
    const fitPts = plan.length>1 ? plan.concat(latlngs) : latlngs;   // show the whole route, not just flown
    map.fitBounds(L.latLngBounds(fitPts).pad(0.12)); renderTrack._fitted=true;
  }

  // last COMPLETE minute (drop a trailing partial bucket that reads artificially low)
  const lastFull = pts.length>=2 ? pts[pts.length-2] : last;

  STATE.altFt = STATE.altFt ?? last.alt;
  STATE.hdg = last.heading;
  STATE.trackGs = lastFull.gs;
  STATE.trackAs = lastFull.as;      // FLIFO airspeed if reported, else wind-triangle TAS
  STATE.vsi = lastFull.vs ?? 0;
  STATE.lat = last.lat; STATE.lon = last.lon;
  STATE.distNm = Math.round(total);
  STATE.lastClock = last.clock;

  $("cHdg").innerHTML=`${last.heading??"—"}<span class="u">°</span>`;
  $("cVs").innerHTML=`${STATE.vsi>0?"+":""}${STATE.vsi.toLocaleString()}<span class="u"> fpm</span>`;
  const flownEst=STATE.flifo?.distanceFlownNm;
  $("acDist").textContent=(flownEst&&flownEst>STATE.distNm)
    ? `~${flownEst.toLocaleString()} nm` : `${STATE.distNm.toLocaleString()} nm`;

  // charts (downsampled per-minute series → fast, no crash)
  const t0=(flight.takeoffClock&&flight.takeoffClock<=start.clock)?flight.takeoffClock:(start.clock||0);
  const labels=pts.map(p=>hms(p.clock-t0));  // hh:mm:ss since departure
  setLine(altChart,0,labels,pts.map(p=>p.alt));
  /* A differentiated point whose minute was captured part-way through reads low and
     throws the FOLLOWING minute high — a spike pair at every uplink chunk boundary
     (CHUNK=30 pts = 30 min, sealed while its final minute was still filling) and on
     the live trailing point. Mask those out of the chart only; p.gs stays raw for
     the popups, the cockpit and the snapshot. Points carrying a FLIFO-reported gsKt
     are exempt: they can't have the artefact, so a real reading is never discarded. */
  const gsRaw=pts.map(p=>p.gs), gsBad=hampelMask(gsRaw);
  setLine(spdChart,0,labels,gsRaw.map((v,i)=>gsBad[i]&&pts[i].gsKt==null?null:v));
  // Dataset 1 is a flat "current airspeed" reference until the track yields a real
  // per-minute series; once it does, plot that instead and let setAirspeedRef stand
  // down (see cockpit.js) so the live reading can't overwrite the history.
  const asSeries=pts.map(p=>p.as??null);
  if((spdChart._hasAsSeries=asSeries.some(v=>v!=null))) setLine(spdChart,1,labels,asSeries);
  setLine(oatChart,0,labels,pts.map(p=>p.oatC??null));
  setLine(windChart,0,labels,pts.map(p=>p.windKt??null));

  // feed the 3D view (flown[] is unwrapped lat/lon so the Pacific crossing stays continuous)
  window.__data3D={ path: pts.map((p,i)=>({lat:flown[i][0],lon:flown[i][1],alt:p.alt||0})), plan };
  if(window.update3D) window.update3D(window.__data3D);
}
