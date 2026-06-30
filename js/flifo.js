// flifo.js — FLIFO status panel + KPH-preferring speed sanitizer. Needs util.js.
// ---- FLIFO status panel ----
// Speed in knots, preferring FLIFO's self-consistent KPH field. Its airSpeedMPH
// is inflated (disagrees with airSpeedKPH), which over-reads TAS and derived Mach.
function sanSpeed(kph,mph){
  let v=Math.abs(parseFloat(kph)); if(isFinite(v)) v*=KKT;
  else { v=Math.abs(parseFloat(mph)); if(!isFinite(v)) return null; v*=KT; }
  return v>30&&v<900 ? v : null;
}
function renderFlifo(f){
  STATE.flifo=f;
  $("orig").textContent=f.originAirportCode||"—";
  $("dest").textContent=f.destinationAirportCode||"—";
  $("origCity").textContent=(f.originCityState||f.originCity||"").replace(/\s*\([^)]*\)/,"");
  $("destCity").textContent=(f.destinationCityState||f.destinationCity||"").replace(/\s*\([^)]*\)/,"");
  $("fnum").textContent=`${f.airlineCode||"UA"} ${f.flightNumber||""}`;
  $("acType").textContent=f.aircraftModel||"—";
  $("acReg").textContent=f.tailNumber||"—";
  $("oat").textContent=(f.airTemperatureC!=null?`${f.airTemperatureC}°C / ${f.airTemperatureF}°F`:"—");
  const wkt=sanSpeed(f.windSpeedKPH,f.windSpeedMPH);
  $("wind").textContent=(f.windDirection&&wkt!=null?`${f.windDirection.trim()} ${Math.round(wkt)} kt`:"calm/—");
  $("depGate").textContent=[f.departureTerminal,f.departureGate].filter(Boolean).join(" · ").trim()||"—";
  $("arrGate").textContent=[f.arrivalTerminal,f.arrivalGate].filter(Boolean).join(" · ").trim()||"—";
  $("depSched").textContent=f.scheduledDepartureTimeOnly||"—";
  $("depAct").textContent=f.actualDepartureTimeOnly||f.estimatedDepartureTimeOnly||"—";
  $("arrSched").textContent=f.scheduledArrivalTimeOnly||"—";
  $("arrEst").textContent=f.estimatedArrivalTimeOnly||"—";

  STATE.altFt = f.altitudeFt? +f.altitudeFt : STATE.altFt;
  STATE.gsKt  = sanSpeed(f.groundSpeedKPH,f.groundSpeedMPH);
  STATE.asKt  = sanSpeed(f.airSpeedKPH,f.airSpeedMPH);
  STATE.oatC  = f.airTemperatureC!=null? +f.airTemperatureC : null;
  STATE.windDir = (f.windDirection||"").trim();
  STATE.windKt = wkt;

  $("cAlt").innerHTML=`${(STATE.altFt||0).toLocaleString()}<span class="u"> ft</span>`;
  $("cAs").innerHTML = STATE.asKt!=null?`${Math.round(STATE.asKt)}<span class="u"> kt</span>`:`—<span class="u"> kt</span>`;
  $("cGs").innerHTML = STATE.gsKt!=null?`${Math.round(STATE.gsKt)}<span class="u"> kt</span>`:`—<span class="u"> kt</span>`;
  if(f.timeRemainingToDestination!=null) $("cToGo").innerHTML=`${f.timeRemainingToDestination}<span class="u"> min</span>`;

  const total=+f.flightDurationMinutes||0, remain=+f.timeRemainingToDestination||0;
  const pct=total>0?clamp(100*(total-remain)/total,0,100):0;
  $("progBar").style.width=pct+"%";
  $("depTime").textContent=f.actualDepartureTimeOnly||f.scheduledDepartureTimeOnly||"";
  $("arrTime").textContent=f.estimatedArrivalTimeOnly||f.scheduledArrivalTimeOnly||"";
  $("remain").textContent=remain?`${Math.floor(remain/60)}h ${pad(remain%60)}m left`:"";

  const air=/flight|air|enroute|cruise/i.test(f.flightStatus||"")&&!/landed|arrived|ground/i.test(f.flightStatus||"");
  setStatus(air?"air":"ground", f.flightStatus||"—");
}
