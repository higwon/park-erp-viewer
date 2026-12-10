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
test('Thursday partial query still displays 81 accumulated overtime minutes',()=>{
 const result=run(`
 getSeoulNow=()=>new Date(2026,11,10,12);
 attendanceQueryRange={startDate:'20261207',endDate:'20261210'};
 const records=[
 {WkDate:'20261207',WeekName:'월',BeginTimeN:'0941',EndTimeN:'1923'},
 {WkDate:'20261208',WeekName:'화',BeginTimeN:'0954',EndTimeN:'1919'},
 {WkDate:'20261209',WeekName:'수',BeginTimeN:'0944',EndTimeN:'1858'},
 {WkDate:'20261210',WeekName:'목'}].map(toAttendanceRecord);
 attendanceRecords=records;
 const summary=calculateTodaySummary(records);
 globalThis.result={extra:summary.weeklyOvertimeMinutes,required:summary.weeklyRequiredMinutes,
 html:createTodayStatus(summary),week:createWeekSection(groupRecordsByWeek(records)[0])};
 `);
 assert.equal(result.extra,81);
 assert.equal(result.required,1920);
 for(const html of [result.html,result.week]){
   assert.match(html,/\+1시간 21분/);
   assert.match(html,/조회분 기준/);
   assert.doesNotMatch(html,/집계 중|확인 필요/);
 }
});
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
