import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../park-erp-viewer.user.js',import.meta.url),'utf8');
function run(body){
 const code=source.replace('    injectApiInterceptor();','').replace('    if (window === window.top) {','    if (false) {');
 const context={window:{},console};
 vm.runInNewContext(code.replace(/\}\)\(\);\s*$/,body+'\n})();'),context);
 return context.result;
}
test('review current behavior across incomplete and completed weeks',()=>{
 const result=run(`
 getSeoulNow=()=>new Date(2026,11,11,12);
 const base=['20261207','20261208','20261209','20261210','20261211'].map((date,i)=>
 toAttendanceRecord({WkDate:date,WeekName:['월','화','수','목','금'][i],BeginTimeN:i<4?'0900':'',EndTimeN:i<4?'1800':'',PaidWkCnt:0}));
 attendanceQueryRange={startDate:'20261207',endDate:'20261211'};
 const complete=calculateTodaySummary(base);
 attendanceRecords=base;
 const calculatorComplete=createManualDepartureCalculator(complete);
 const missing=base.map(r=>({...r}));missing[3].checkOutTime=null;
 const pending=calculateTodaySummary(missing);
 attendanceRecords=missing;
 const calculatorPending=createManualDepartureCalculator(pending);
 attendanceQueryRange={startDate:'20261201',endDate:'20261211'};
 const past=[toAttendanceRecord({WkDate:'20261201',WeekName:'화',BeginTimeN:'0900',EndTimeN:'1800'})];
 globalThis.result={completeRequired:complete.requiredTodayMinutes,
 pendingRequired:pending.requiredTodayMinutes,
 pendingPrior:pending.priorWorkMinutes,
 completeCalculator:calculatorComplete.includes('attendance-calculator-start'),
 pendingCalculator:calculatorPending.includes('attendance-calculator-start'),
 partialPastWeekCount:groupRecordsByWeek(past).length};
 `);
 // Characterization checks: document current behavior, not approval of its UX.
 assert.equal(result.completeRequired,480);
 assert.equal(result.pendingRequired,960);
 assert.equal(result.partialPastWeekCount,1);
 assert.equal(result.completeCalculator,true);
 assert.equal(result.pendingCalculator,false);
 console.log('Current behavior:',JSON.stringify(result));
});
