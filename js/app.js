// app.js — event wiring (buttons, tabs, about modal) + boot. Loaded LAST.
$("refreshBtn").onclick=loadLive;
$("autoBtn").onclick=()=>{ autoOn=!autoOn; $("autoBtn").textContent="Auto: "+(autoOn?"ON":"OFF");
  if(autoOn){ loadLive(); autoTimer=setInterval(loadLive,30000); } else { clearInterval(autoTimer); autoTimer=null; } };
// about modal
const infoModal=$("infoModal");
const toggleInfo=open=>infoModal.classList.toggle("open",open);
$("infoBtn").onclick=()=>toggleInfo(true);
$("infoClose").onclick=()=>toggleInfo(false);
infoModal.onclick=e=>{ if(e.target===infoModal) toggleInfo(false); };  // click backdrop to dismiss
document.addEventListener("keydown",e=>{ if(e.key==="Escape") toggleInfo(false); });

// tabs
document.querySelectorAll(".tab").forEach(t=>t.onclick=()=>{
  document.querySelectorAll(".tab").forEach(x=>x.classList.remove("active"));
  document.querySelectorAll(".view").forEach(x=>x.classList.remove("active"));
  t.classList.add("active"); $(t.dataset.view).classList.add("active");
  if(t.dataset.view==="mapView") setTimeout(()=>map.invalidateSize(),50);
  if(t.dataset.view==="threeView" && window.on3DShown) setTimeout(window.on3DShown,50);
});
$("loadPaste").onclick=()=>{ try{ renderTrack(extractFlight(JSON.parse($("paste").value))); updateCockpit(); }
  catch(e){ setStatus("err","Parse error: "+e.message); } };
$("demoBtn").onclick=()=>{ renderTrack(demo());
  renderFlifo({originAirportCode:"SFO",destinationAirportCode:"JFK",airlineCode:"UA",flightNumber:"DEMO",
    aircraftModel:"Boeing 777-300ER",flightStatus:"In Flight (demo)",flightDurationMinutes:330,timeRemainingToDestination:120,
    altitudeFt:"37000",groundSpeedMPH:"540",airSpeedMPH:"600",airTemperatureC:"-45",windDirection:"W",windSpeedMPH:"60"});
  updateCockpit(); };
(async()=>{
  initCharts(); buildCockpit();
  try{
    const probe=await fetch("/state",{cache:"no-store"});
    if(probe.ok){ await loadLive(); autoTimer=setInterval(loadLive,30000); return; }
    throw new Error("no /state");
  }catch{
    setStatus("err","No data source — showing demo. (Run server.py locally, or open the published viewer.)");
    $("demoBtn").click();
  }
})();
