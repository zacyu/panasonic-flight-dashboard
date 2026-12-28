// cockpit.js — SVG six-pack instruments + derived attitude/Mach. Needs util.js.
/* ============ COCKPIT INSTRUMENTS ============ */
const NS="http://www.w3.org/2000/svg";
function el(tag,attrs){const e=document.createElementNS(NS,tag);for(const k in attrs)e.setAttribute(k,attrs[k]);return e;}
function svgRoot(host){const s=el("svg",{viewBox:"-100 -100 200 200"});host.appendChild(s);
  s.appendChild(el("circle",{class:"g-face",cx:0,cy:0,r:96})); return s;}

// generic 270° circular gauge; angle 0 = up (12 o'clock), clockwise positive
function makeGauge(hostId,{min,max,majors,fmt,arcs}){
  const s=svgRoot($(hostId));
  const A0=-135,A1=135;
  const ang=v=>A0+(clamp(v,min,max)-min)/(max-min)*(A1-A0);
  const polar=(a,r)=>[Math.sin(a*Math.PI/180)*r,-Math.cos(a*Math.PI/180)*r];
  (arcs||[]).forEach(([from,to,col])=>{
    const a0=ang(from),a1=ang(to);
    const[x0,y0]=polar(a0,84),[x1,y1]=polar(a1,84);
    const large=(a1-a0)>180?1:0;
    s.appendChild(el("path",{class:"g-arc",stroke:col,d:`M${x0} ${y0} A84 84 0 ${large} 1 ${x1} ${y1}`}));
  });
  for(let i=0;i<=majors;i++){
    const v=min+(max-min)*i/majors,a=ang(v);
    const[x1,y1]=polar(a,72),[x2,y2]=polar(a,84);
    s.appendChild(el("line",{class:"g-tick major",x1,y1,x2,y2}));
    const[lx,ly]=polar(a,58);
    const t=el("text",{class:"g-lbl",x:lx,y:ly}); t.textContent=fmt?fmt(v):v; s.appendChild(t);
    if(i<majors)for(let j=1;j<5;j++){const vv=v+(max-min)/majors*j/5,aa=ang(vv);
      const[a1x,a1y]=polar(aa,76),[a2x,a2y]=polar(aa,84);
      s.appendChild(el("line",{class:"g-tick",x1:a1x,y1:a1y,x2:a2x,y2:a2y}));}
  }
  const needle=el("line",{class:"g-needle",x1:0,y1:12,x2:0,y2:-70});
  s.appendChild(needle); s.appendChild(el("circle",{class:"g-hub",cx:0,cy:0,r:6}));
  return {update(v,warn){const a=isFinite(v)?ang(v):A0;
    needle.setAttribute("transform",`rotate(${a})`);
    needle.setAttribute("class","g-needle"+(warn?" warn":""));}};
}

// heading compass: rotate card so current heading is under the top lubber line
function makeCompass(hostId){
  const s=svgRoot($(hostId));
  s.appendChild(el("path",{d:"M0 -98 L-7 -84 L7 -84 Z",fill:"#2dd4bf"})); // lubber
  const card=el("g",{}); s.appendChild(card);
  const polar=(a,r)=>[Math.sin(a*Math.PI/180)*r,-Math.cos(a*Math.PI/180)*r];
  for(let d=0;d<360;d+=10){
    const[x1,y1]=polar(d,d%30===0?70:78),[x2,y2]=polar(d,84);
    card.appendChild(el("line",{class:"g-tick"+(d%30===0?" major":""),x1,y1,x2,y2}));
  }
  const N={0:"N",90:"E",180:"S",270:"W"};
  for(let d=0;d<360;d+=30){const[lx,ly]=polar(d,56);
    const t=el("text",{class:"g-lbl",x:lx,y:ly,style:N[d]?"fill:#cdd9e5;font-weight:700":""});
    t.textContent=N[d]||d/10; card.appendChild(t);}
  // fixed aircraft symbol
  s.appendChild(el("path",{d:"M0 -22 L0 22 M-14 0 L14 0 M-8 16 L8 16",stroke:"#f59e0b","stroke-width":3,fill:"none","stroke-linecap":"round"}));
  return {update(h){ card.setAttribute("transform",`rotate(${-(h||0)})`); }};
}

// attitude indicator (derived): pitch shifts horizon, bank rotates
function makeAdi(hostId){
  const s=svgRoot($(hostId));
  const clip=el("clipPath",{id:"adiClip"}); clip.appendChild(el("circle",{cx:0,cy:0,r:92})); s.appendChild(clip);
  const g=el("g",{"clip-path":"url(#adiClip)"}); s.appendChild(g);
  const moving=el("g",{}); g.appendChild(moving);
  moving.appendChild(el("rect",{x:-200,y:-200,width:400,height:200,fill:"#2a6db0"})); // sky
  moving.appendChild(el("rect",{x:-200,y:0,width:400,height:200,fill:"#7a5230"}));     // ground
  moving.appendChild(el("line",{x1:-200,y1:0,x2:200,y2:0,stroke:"#dfe7ee","stroke-width":2}));
  for(let p=-20;p<=20;p+=10){ if(p===0)continue; const y=-p*3.0;
    moving.appendChild(el("line",{x1:-18,y1:y,x2:18,y2:y,stroke:"#dfe7ee","stroke-width":1.5}));
    const t=el("text",{class:"g-lbl",x:24,y,style:"fill:#dfe7ee"}); t.textContent=Math.abs(p); moving.appendChild(t);}
  // fixed aircraft + bank pointer
  s.appendChild(el("path",{d:"M-40 0 L-14 0 M40 0 L14 0 M0 0 l0 4",stroke:"#f59e0b","stroke-width":4,"stroke-linecap":"round",fill:"none"}));
  s.appendChild(el("circle",{cx:0,cy:0,r:3,fill:"#f59e0b"}));
  s.appendChild(el("path",{d:"M0 -92 L-6 -80 L6 -80 Z",fill:"#2dd4bf"}));
  return {update(pitch,bank){
    moving.setAttribute("transform",`rotate(${-(bank||0)}) translate(0 ${(pitch||0)*3.0})`);
  }};
}

/* Airspeed-indicator envelope by aircraft type. `red` is a representative max-cruise
   TAS limit (≈ Mmo), `max` is the dial range (multiple of 100 for clean ticks). The gauge
   shows TAS, so these are nominal cruise limits rather than the placarded Vmo (KIAS). */
const ACFT_DB=[
  {re:/787|78[0-9]\b|B78/i,                    label:"Boeing 787",  mmo:.90, red:540, max:700},
  {re:/747|74[0-9]\b/i,                        label:"Boeing 747",  mmo:.92, red:540, max:700},
  {re:/777|77[WXLHF]|B77/i,                    label:"Boeing 777",  mmo:.89, red:520, max:600},
  {re:/767|76[0-9]\b/i,                        label:"Boeing 767",  mmo:.86, red:500, max:600},
  {re:/757|75[0-9]\b/i,                        label:"Boeing 757",  mmo:.86, red:490, max:600},
  {re:/737|73[0-9]\b|B73|MAX/i,                label:"Boeing 737",  mmo:.82, red:460, max:500},
  {re:/A38|A380/i,                             label:"Airbus A380", mmo:.89, red:520, max:600},
  {re:/A35|A350/i,                             label:"Airbus A350", mmo:.89, red:520, max:600},
  {re:/A33|A330/i,                             label:"Airbus A330", mmo:.86, red:500, max:600},
  {re:/A34|A340/i,                             label:"Airbus A340", mmo:.86, red:500, max:600},
  {re:/A31|A32|A320|A321|A319|A318/i,          label:"Airbus A320", mmo:.82, red:460, max:500},
  {re:/E1[79]|E7[05]|ERJ|EMB|175|190|195/i,    label:"Embraer E-Jet", mmo:.82, red:440, max:500},
  {re:/CRJ|CL[0-9]/i,                          label:"Bombardier CRJ", mmo:.85, red:460, max:500},
];
const ACFT_DEFAULT={label:"Jet (generic)", mmo:.86, red:500, max:600};
function aircraftProfile(f){
  const s=`${f?.aircraftModel||""} ${f?.equipmentCode||""}`;
  return ACFT_DB.find(a=>a.re.test(s))||ACFT_DEFAULT;
}

let INST=null;
// (re)build the airspeed gauge for the current aircraft — green/normal, amber caution, red beyond limit
function setAsiGauge(p){
  if(STATE.asiCfg && STATE.asiCfg.label===p.label) return;   // only when the type changes
  $("gAsi").innerHTML="";
  INST.asi=makeGauge("gAsi",{min:0,max:p.max,majors:Math.round(p.max/100),
    arcs:[[0,90,"#3b82f6"],[Math.max(0,p.red-30),p.red,"#f59e0b"],[p.red,p.max,"#f87171"]]});
  $("tAsi").textContent=`Airspeed · KT · ${p.label} · Mmo ${p.mmo.toFixed(2)}`;
  STATE.asiCfg=p;
}
function buildCockpit(){
  INST={
    alt:makeGauge("gAlt",{min:0,max:45000,majors:9,fmt:v=>v/1000,arcs:[[0,1000,"#3b82f6"]]}),
    vsi:makeGauge("gVsi",{min:-6000,max:6000,majors:6,fmt:v=>v/1000}),
    gs :makeGauge("gGs",{min:0,max:600,majors:6}),
    hdg:makeCompass("gHdg"),
    adi:makeAdi("gAdi"),
  };
  setAsiGauge(ACFT_DEFAULT);   // replaced once the FLIFO aircraft type arrives
}
function updateCockpit(){
  if(!INST) return;
  // Both speeds prefer FLIFO's live reading and fall back to the track: ground speed
  // differentiated from position, airspeed derived from the wind triangle.
  const as=STATE.asKt!=null?STATE.asKt:STATE.trackAs;
  const gs=STATE.gsKt!=null?STATE.gsKt:STATE.trackGs, alt=STATE.altFt;
  const prof=aircraftProfile(STATE.flifo); setAsiGauge(prof);
  INST.asi.update(as, as!=null&&as>prof.red);
  INST.alt.update(alt);
  INST.vsi.update(STATE.vsi, Math.abs(STATE.vsi||0)>2500);
  INST.gs.update(gs);
  INST.hdg.update(STATE.hdg);

  // derived attitude
  const gsFtMin=(gs||0)*101.269;
  const fpa = gsFtMin>0 ? Math.atan2(STATE.vsi||0, gsFtMin)*180/Math.PI : 0;
  let bank=0;
  if(STATE.prevHdg!=null && STATE.prevClock!=null && STATE.lastClock>STATE.prevClock){
    let dh=STATE.hdg-STATE.prevHdg; if(dh>180)dh-=360; if(dh<-180)dh+=360;
    const dtMin=(STATE.lastClock-STATE.prevClock)/60;
    const omega=(dh/dtMin)*Math.PI/180/60;          // rad/s
    const V=(gs||0)*0.514444;                         // m/s
    bank=Math.atan2(omega*V,9.81)*180/Math.PI;
  }
  bank=clamp(bank,-30,30);
  INST.adi.update(clamp(fpa,-20,20),bank);
  STATE.prevHdg=STATE.hdg; STATE.prevClock=STATE.lastClock;

  // readouts
  $("rAsi").innerHTML = as!=null?`${Math.round(as)} <small>TAS</small>`:"—";
  $("rAlt").textContent = alt?`${alt.toLocaleString()} ft`:"—";
  $("rVsi").textContent = STATE.vsi!=null?`${STATE.vsi>0?"+":""}${STATE.vsi.toLocaleString()} fpm`:"—";
  $("rGs").textContent = gs!=null?`${Math.round(gs)} kt`:"—";
  $("rHdg").textContent = STATE.hdg!=null?`${pad(Math.round(STATE.hdg))}°`:"—";
  $("rAdi").textContent = `${fpa>=0?"+":""}${fpa.toFixed(1)}° · ${bank>=0?"R":"L"}${Math.abs(bank).toFixed(0)}°`;

  // data block
  const T=STATE.oatC!=null?STATE.oatC+273.15:null;
  const aSound=T?38.967*Math.sqrt(T):null;
  const mach=(as!=null&&aSound)?as/aSound:null;
  $("dMach").innerHTML=mach!=null?`≈${mach.toFixed(2)}`:"—";  // approx: FLIFO airspeed runs high
  $("dTas").innerHTML=as!=null?`${Math.round(as)}<small> kt</small>`:"—";
  $("dOat").innerHTML=STATE.oatC!=null?`${STATE.oatC}<small> °C</small>`:"—";
  $("dWind").textContent=STATE.windKt!=null?`${STATE.windDir} ${Math.round(STATE.windKt)} kt`
    :(STATE.windDir?`${STATE.windDir} — kt`:"—");
  $("dPos").textContent=STATE.lat!=null?`${STATE.lat.toFixed(2)}, ${STATE.lon.toFixed(2)}`:"—";
  const hw=(as!=null&&gs!=null)?Math.round(as-gs):null;   // +head, -tail
  $("dHwind").innerHTML=hw!=null?`${hw>=0?"+":""}${hw}<small> kt ${hw>=0?"head":"tail"}</small>`:"—";
  $("dFpa").innerHTML=`${fpa>=0?"+":""}${fpa.toFixed(1)}<small> °</small>`;
  $("dUpd").textContent=STATE.lastClock?hhmm(STATE.lastClock):"—";

  // flifo.js paints these from FLIFO alone and leaves them "—" when it reports a
  // sentinel; repaint with the resolved values so the strip agrees with the gauges.
  if(STATE.asKt==null&&as!=null) $("cAs").innerHTML=`${Math.round(as)}<span class="u"> kt</span>`;
  if(STATE.gsKt==null&&gs!=null) $("cGs").innerHTML=`${Math.round(gs)}<span class="u"> kt</span>`;

  if(as!=null) setAirspeedRef(as);
}
