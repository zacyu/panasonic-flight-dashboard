// data.js — resilient /state loader, freshness, demo + paste fallbacks. Needs the render fns above.
// ---- live loaders (resilient to flaky in-flight Wi-Fi) ----
async function fetchJSON(url,tries=4){
  let last;
  for(let i=0;i<tries;i++){
    try{
      const ctl=new AbortController(); const to=setTimeout(()=>ctl.abort(),20000);
      const r=await fetch(url,{signal:ctl.signal,cache:"no-store"}); clearTimeout(to);
      if(!r.ok) throw new Error("HTTP "+r.status);
      const j=await r.json(); if(j&&j.error) throw new Error(j.error);
      return j;
    }catch(e){ last=e; if(i<tries-1) await new Promise(s=>setTimeout(s,Math.min(600*2**i,4000))); }
  }
  throw last;
}
// Show how fresh the snapshot is (server receive time preferred; clocks are NTP-synced).
function showFreshness(snap){
  const el=$("fresh"); if(!el) return;
  const t=snap.recv ?? snap.ts; if(!t){ el.textContent=""; return; }
  const age=Math.max(0,Math.floor(Date.now()/1000)-t);
  el.textContent=" · "+(age<90?`updated ${age}s ago`
    : age<3600?`stale ${Math.floor(age/60)}m ago` : `stale ${Math.floor(age/3600)}h ago`);
  el.style.color = age<90 ? "var(--good)" : "var(--accent-2)";
}
let failStreak=0;
async function loadLive(){
  // single snapshot endpoint: /state serves both local server.py and the public Worker
  let snap;
  try{ snap=await fetchJSON("/state"); }
  catch(e){
    failStreak++; $("liveDot").classList.remove("live");
    const tx=$("statusTxt"); if(tx) tx.textContent = STATE.flifo
      ? `Reconnecting… (${failStreak} miss${failStreak>1?"es":""}, last good ${STATE.lastClock?hhmm(STATE.lastClock):"—"})`
      : "Connecting…";
    return;
  }
  if(snap.empty){   // Worker is up but the aircraft uplink hasn't broadcast yet
    $("liveDot").classList.remove("live");
    const tx=$("statusTxt"); if(tx) tx.textContent="Waiting for the aircraft uplink to start broadcasting…";
    return;
  }
  if(snap.flifo) renderFlifo(snap.flifo);
  if(snap.flight && snap.flight.trackList) renderTrack(snap.flight);
  failStreak=0; $("liveDot").classList.add("live");
  updateCockpit(); showFreshness(snap);
}
function extractFlight(json){const d=json.data||json;
  if(d.flight0) return d.flight0;
  const k=Object.keys(d).find(k=>/^flight/.test(k)&&d[k]&&d[k].trackList);
  if(k) return d[k]; if(d.trackList) return d; throw new Error("No trackList found");}
function demo(){
  const sfo=[37.62,-122.38],jfk=[40.64,-73.78],n=90,t0=Math.floor(Date.now()/1000)-n*180,track=[];
  for(let i=0;i<n;i++){const f=i/(n-1);
    const lat=sfo[0]+(jfk[0]-sfo[0])*f+Math.sin(f*Math.PI)*4, lon=sfo[1]+(jfk[1]-sfo[1])*f;
    let alt; if(f<.12) alt=37000*(f/.12); else if(f>.88) alt=37000*((1-f)/.12); else alt=37000+Math.sin(f*20)*400;
    // 5 sub-samples per minute, minute-quantized clock (mirrors the real feed)
    for(let s=0;s<5;s++) track.push({latitude:+(lat+s*1e-4).toFixed(4),longitude:+(lon+s*1.5e-3).toFixed(4),
      clock:t0+i*60,gs:null,heading:Math.round(75+Math.sin(f*Math.PI)*15),altitude:Math.round(alt),type:"DATALINK"});}
  return {id:"DEMO",trackList:track};
}
