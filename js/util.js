// util.js — shared constants, helpers, and mutable global state (STATE, charts, layer).
// Loaded FIRST: the other classic scripts share its top-level scope, so order matters.
const $ = id => document.getElementById(id);
const KT = 0.868976;            // mph -> kt
const KKT = 0.539957;           // kph -> kt
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
// airplane silhouette, nose pointing NORTH (up), symmetric about x=12, centred in a 24×24 box
const PLANE_SVG=`<svg viewBox="0 0 24 24"><path fill="#2dd4bf" stroke="#06251f" stroke-width="0.6"
 d="M12 1.5 L13 10 L22 15 L22 16.5 L13 13.5 L13 19 L15.5 21 L15.5 22.2 L12 21 L8.5 22.2 L8.5 21 L11 19 L11 13.5 L2 16.5 L2 15 L11 10 Z"/></svg>`;
let layer, altChart, spdChart, oatChart, windChart, autoTimer=null, autoOn=true;
let STATE={};
function altColor(ft){
  if(ft==null) return "#64748b";
  const s=[[0,[59,130,246]],[18000,[45,212,191]],[28000,[52,211,153]],[34000,[245,158,11]],[42000,[248,113,113]]];
  const t=clamp(ft,0,42000);
  for(let i=0;i<s.length-1;i++){const[a,ca]=s[i],[b,cb]=s[i+1];
    if(t>=a&&t<=b){const f=(t-a)/(b-a);const c=ca.map((v,k)=>Math.round(v+(cb[k]-v)*f));return `rgb(${c[0]},${c[1]},${c[2]})`;}}
  return "#f87171";
}
function haversine(a,b){
  const R=3440.065,toR=d=>d*Math.PI/180;
  const dLat=toR(b.lat-a.lat),dLon=toR(b.lon-a.lon);
  const h=Math.sin(dLat/2)**2+Math.cos(toR(a.lat))*Math.cos(toR(b.lat))*Math.sin(dLon/2)**2;
  return 2*R*Math.asin(Math.sqrt(h));
}
// Unwrap longitudes so a Pacific-crossing path stays continuous past ±180°
// (Leaflet would otherwise draw the segment the long way around the globe).
function unwrap(coords){
  let out=[],off=0,prev=null;
  for(const [lat,lon] of coords){
    if(prev!==null){ const d=(lon+off)-prev; if(d>180) off-=360; else if(d<-180) off+=360; }
    const adj=lon+off; out.push([lat,adj]); prev=adj;
  }
  return out;
}
/* Hampel filter: flag values sitting far outside their local median. The threshold
   scales with the window's median absolute deviation, so a steady ramp (climb,
   descent) passes untouched while an isolated spike doesn't; `floor` stops a
   dead-quiet cruise window — where the MAD collapses to ~0 — from flagging
   ordinary few-knot jitter. Returns a boolean mask, never mutates the input. */
function hampelMask(v,k=4,nSig=3,floor=30){
  const med=a=>{const s=[...a].sort((x,y)=>x-y),m=s.length>>1;
    return s.length%2?s[m]:(s[m-1]+s[m])/2;};
  return v.map((x,i)=>{
    if(x==null) return false;
    const w=v.slice(Math.max(0,i-k),i+k+1).filter(n=>n!=null);
    if(w.length<3) return false;
    const m=med(w), mad=1.4826*med(w.map(n=>Math.abs(n-m)));
    return Math.abs(x-m)>Math.max(nSig*mad,floor);
  });
}
const pad=n=>String(n).padStart(2,"0");
const hhmm=ts=>{const d=new Date(ts*1000);return pad(d.getUTCHours())+":"+pad(d.getUTCMinutes())+"Z";};
const hms=sec=>{sec=Math.max(0,Math.round(sec));return pad(sec/3600|0)+":"+pad(sec/60%60|0)+":"+pad(sec%60);};

function setStatus(kind,text){
  const cls=kind==="air"?"air":kind==="ground"?"ground":"err";
  const lbl=kind==="air"?"IN FLIGHT":kind==="ground"?"ON GROUND":kind==="ok"?"LOADED":"ERROR";
  $("status").innerHTML=`<span class="badge ${cls}">${lbl}</span><span id="statusTxt">${text}</span>`;
}

// FlightAware proxy reports altitude in feet; raw AeroAPI paste in hundreds of feet.
function altFactor(track){const max=Math.max(...track.map(p=>p.altitude||0)); return (max>0&&max<2000)?100:1;}
