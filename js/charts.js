// charts.js — Chart.js setup + line helpers. Needs util.js (chart globals).
function setLine(chart,ds,labels,data){
  chart.data.labels=labels;
  chart.data.datasets[ds].data=data;
  chart.update("none");
}
function setAirspeedRef(kt){
  if(spdChart._hasAsSeries) return;   // a real per-minute series is charted; don't flatten it
  const labels=spdChart.data.labels;
  spdChart.data.datasets[1].data=labels.map(()=>kt);
  spdChart.update("none");
}
function initCharts(){
  const base=(color)=>({borderColor:color,backgroundColor:color+"22",fill:true,tension:.25,pointRadius:0,borderWidth:2});
  const opts=yt=>({responsive:true,maintainAspectRatio:false,animation:false,
    plugins:{legend:{display:false},tooltip:{intersect:false,mode:"index"}},
    scales:{x:{ticks:{color:"#8b9bb0",maxTicksLimit:8,font:{size:9}},grid:{color:"#1a222e"}},
      y:{ticks:{color:"#8b9bb0",font:{size:9}},grid:{color:"#1a222e"}}}});
  altChart=new Chart($("altChart"),{type:"line",data:{labels:[],datasets:[base("#2dd4bf")]},options:opts()});
  spdChart=new Chart($("spdChart"),{type:"line",data:{labels:[],datasets:[
    // spanGaps: masked outliers (see renderTrack) are nulls — bridge them instead
    // of punching holes through the filled area.
    {...base("#f59e0b"),label:"Ground speed",spanGaps:true},
    {data:[],borderColor:"#e6edf3",borderDash:[5,4],borderWidth:1.5,pointRadius:0,fill:false,label:"Airspeed"}]},options:opts()});
  oatChart=new Chart($("oatChart"),{type:"line",data:{labels:[],datasets:[{...base("#60a5fa"),spanGaps:true}]},options:opts()});
  windChart=new Chart($("windChart"),{type:"line",data:{labels:[],datasets:[{...base("#a78bfa"),spanGaps:true}]},options:opts()});
}
