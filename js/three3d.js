// three3d.js — 3D globe + flight path (ES module). Decoupled from the classic scripts;
// bridges only via window.update3D / window.on3DShown / window.__data3D.
// ---- 3D flight-path view on a globe (Three.js) ----
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const host=document.getElementById("three3d");
const R=100, VEX=45, EARTH_NM=3440.065;   // globe radius; altitude exaggeration
let renderer, scene, camera, controls, globe, pathGroup=null, pending=null, framed=false;

// mirror the 2D altitude ramp, as a THREE.Color
function altColor3(ft){
  const s=[[0,[59,130,246]],[18000,[45,212,191]],[28000,[52,211,153]],[34000,[245,158,11]],[42000,[248,113,113]]];
  const t=Math.max(0,Math.min(42000,ft||0));
  for(let i=0;i<s.length-1;i++){const[a,ca]=s[i],[b,cb]=s[i+1];
    if(t>=a&&t<=b){const f=(t-a)/(b-a);
      return new THREE.Color((ca[0]+(cb[0]-ca[0])*f)/255,(ca[1]+(cb[1]-ca[1])*f)/255,(ca[2]+(cb[2]-ca[2])*f)/255);}}
  return new THREE.Color(0.97,0.44,0.44);
}

// lat/lon/altitude → point on (or above) the globe; altitude exaggerated to be visible
function llToVec(lat,lon,altFt){
  const phi=(90-lat)*Math.PI/180, theta=(lon+180)*Math.PI/180;
  const r=R + ((altFt||0)/6076.12)*(R/EARTH_NM)*VEX;
  return new THREE.Vector3(-r*Math.sin(phi)*Math.cos(theta), r*Math.cos(phi), r*Math.sin(phi)*Math.sin(theta));
}

function initThree(){
  renderer=new THREE.WebGLRenderer({antialias:true,alpha:true});
  renderer.setPixelRatio(Math.min(window.devicePixelRatio,2));
  host.appendChild(renderer.domElement);
  scene=new THREE.Scene();
  camera=new THREE.PerspectiveCamera(45,1,0.1,6000);
  controls=new OrbitControls(camera,renderer.domElement);
  controls.enableDamping=true; controls.dampingFactor=0.08; controls.autoRotateSpeed=0.45;
  controls.minDistance=R*1.2; controls.maxDistance=R*6;
  scene.add(new THREE.AmbientLight(0xffffff,1.0));

  // Earth — equirectangular texture from a public CDN (CORS-open)
  const tex=new THREE.TextureLoader().load(
    "https://unpkg.com/three-globe/example/img/earth-blue-marble.jpg",
    ()=>{ if(renderer && document.getElementById("threeView").classList.contains("active")) renderer.render(scene,camera); });
  tex.colorSpace=THREE.SRGBColorSpace;
  globe=new THREE.Mesh(new THREE.SphereGeometry(R,72,72), new THREE.MeshBasicMaterial({map:tex}));
  scene.add(globe);
  // faint atmosphere
  scene.add(new THREE.Mesh(new THREE.SphereGeometry(R*1.025,48,48),
    new THREE.MeshBasicMaterial({color:0x3aa0ff,transparent:true,opacity:0.08,side:THREE.BackSide})));
  // starfield
  const sv=[]; for(let i=0;i<1400;i++){const v=new THREE.Vector3().randomDirection().multiplyScalar(1800); sv.push(v.x,v.y,v.z);}
  const sg=new THREE.BufferGeometry(); sg.setAttribute("position",new THREE.Float32BufferAttribute(sv,3));
  scene.add(new THREE.Points(sg,new THREE.PointsMaterial({color:0x9fb2c6,size:2,sizeAttenuation:false})));

  loadGeo();   // country borders + name labels overlay

  camera.position.set(0,40,R*3); controls.target.set(0,0,0);
  resize(); new ResizeObserver(resize).observe(host); animate();
}
function resize(){
  if(!renderer) return;
  const w=host.clientWidth||1, h=host.clientHeight||1;
  renderer.setSize(w,h);   // updateStyle=true: canvas CSS size matches container (fixes HiDPI crop/offset)
  camera.aspect=w/h; camera.updateProjectionMatrix();
}
function animate(){
  requestAnimationFrame(animate);
  if(!renderer || !document.getElementById("threeView").classList.contains("active")) return;
  controls.update(); renderer.render(scene,camera);
}
function frameCamera(path){
  // aim along the route's mean direction so the flight faces the viewer, at a distance
  // that fits the whole globe in frame given the current viewport aspect
  const dir=new THREE.Vector3();
  (path||[]).forEach(p=>dir.add(llToVec(p.lat,p.lon,0)));
  if(path&&path.length) dir.multiplyScalar(1/path.length).normalize(); else dir.set(0,0.4,1).normalize();
  const vFov=camera.fov*Math.PI/180;
  const hFov=2*Math.atan(Math.tan(vFov/2)*Math.max(camera.aspect,0.0001));
  const dist=(R*1.34)/Math.sin(Math.min(vFov,hFov)/2);   // tangent fit with margin
  camera.position.copy(dir.multiplyScalar(dist));
  controls.target.set(0,0,0); controls.update();
}

// ---- country borders + labels (Natural Earth GeoJSON via jsDelivr; CORS-open) ----
function loadGeo(){
  fetch("https://cdn.jsdelivr.net/gh/nvkelso/natural-earth-vector@v5.1.2/geojson/ne_110m_admin_0_countries.geojson")
    .then(r=>r.json()).then(buildGeo).catch(()=>{ /* offline: globe still works without borders */ });
}
function buildGeo(geo){
  if(!scene || !geo || !geo.features) return;
  const segs=[];
  for(const f of geo.features){
    const g=f.geometry; if(!g) continue;
    const polys = g.type==="Polygon"?[g.coordinates] : g.type==="MultiPolygon"?g.coordinates : [];
    for(const poly of polys){
      const ring=poly[0]; if(!ring||ring.length<2) continue;
      for(let i=0;i<ring.length-1;i++){
        const a=llToVec(ring[i][1],ring[i][0],0).multiplyScalar(1.0015);
        const b=llToVec(ring[i+1][1],ring[i+1][0],0).multiplyScalar(1.0015);
        segs.push(a.x,a.y,a.z, b.x,b.y,b.z);
      }
    }
  }
  const bg=new THREE.BufferGeometry();
  bg.setAttribute("position", new THREE.Float32BufferAttribute(segs,3));
  scene.add(new THREE.LineSegments(bg, new THREE.LineBasicMaterial({color:0x86a0b4,transparent:true,opacity:0.42})));
}

function build(data){
  if(!scene) return;
  if(pathGroup){ scene.remove(pathGroup); pathGroup.traverse(o=>{o.geometry&&o.geometry.dispose(); o.material&&o.material.dispose();}); }
  pathGroup=new THREE.Group(); scene.add(pathGroup);
  const path=(data&&data.path)||[], plan=(data&&data.plan)||[];
  if(!path.length) return;

  // planned route hugging the surface
  if(plan.length>1){
    const pg=new THREE.BufferGeometry().setFromPoints(plan.map(([la,lo])=>llToVec(la,lo,0).multiplyScalar(1.003)));
    pathGroup.add(new THREE.Line(pg,new THREE.LineBasicMaterial({color:0xcfe0ee,transparent:true,opacity:0.7})));
  }

  // translucent altitude curtain from the path down to the surface
  const rv=[], rc=[], idx=[];
  for(let i=0;i<path.length;i++){
    const top=llToVec(path[i].lat,path[i].lon,path[i].alt), bot=llToVec(path[i].lat,path[i].lon,0);
    rv.push(top.x,top.y,top.z, bot.x,bot.y,bot.z);
    const c=altColor3(path[i].alt); rc.push(c.r,c.g,c.b, c.r,c.g,c.b);
  }
  for(let i=0;i<path.length-1;i++){const a=i*2; idx.push(a,a+1,a+2, a+2,a+1,a+3);}
  const rg=new THREE.BufferGeometry();
  rg.setAttribute("position",new THREE.Float32BufferAttribute(rv,3));
  rg.setAttribute("color",new THREE.Float32BufferAttribute(rc,3));
  rg.setIndex(idx);
  pathGroup.add(new THREE.Mesh(rg,new THREE.MeshBasicMaterial(
    {vertexColors:true,transparent:true,opacity:0.28,side:THREE.DoubleSide,depthWrite:false})));

  // flown path, coloured by altitude
  const lg=new THREE.BufferGeometry().setFromPoints(path.map(p=>llToVec(p.lat,p.lon,p.alt)));
  lg.setAttribute("color",new THREE.Float32BufferAttribute(
    path.flatMap(p=>{const c=altColor3(p.alt);return [c.r,c.g,c.b];}),3));
  pathGroup.add(new THREE.Line(lg,new THREE.LineBasicMaterial({vertexColors:true})));

  // origin dot + current aircraft cone (oriented along the last segment)
  const s=llToVec(path[0].lat,path[0].lon,0).multiplyScalar(1.004);
  const sm=new THREE.Mesh(new THREE.SphereGeometry(1.1,12,12),new THREE.MeshBasicMaterial({color:0xcfe0ee}));
  sm.position.copy(s); pathGroup.add(sm);
  const L=path[path.length-1], lp=llToVec(L.lat,L.lon,L.alt);
  const cone=new THREE.Mesh(new THREE.ConeGeometry(1.9,5.5,16),new THREE.MeshBasicMaterial({color:0x2dd4bf}));
  cone.position.copy(lp);
  if(path.length>1){ const prev=path[path.length-2];
    const d=lp.clone().sub(llToVec(prev.lat,prev.lon,prev.alt)).normalize();
    if(d.length()>0) cone.quaternion.setFromUnitVectors(new THREE.Vector3(0,1,0),d); }
  pathGroup.add(cone);
}

window.update3D=data=>{ pending=data; build(data); };
window.on3DShown=()=>{   // tab just became visible → correct aspect is known now
  resize(); if(pending) build(pending);
  if(!framed){ frameCamera(pending&&pending.path); framed=true; }
};

initThree();
pending=window.__data3D||null;
if(pending) build(pending);

document.getElementById("t3dReset").onclick=()=>frameCamera(pending&&pending.path);
let spin=false;
document.getElementById("t3dSpin").onclick=e=>{ spin=!spin; controls.autoRotate=spin;
  e.target.textContent="Auto-rotate: "+(spin?"on":"off"); };
