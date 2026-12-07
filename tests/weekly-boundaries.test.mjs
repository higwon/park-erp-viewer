import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source = readFileSync(new URL('../park-erp-viewer.user.js', import.meta.url), 'utf8');
test('unpaid leave rendering and last-workday calculations are consistent', () => {
    const code = source.replace('    injectApiInterceptor();', '')
        .replace('    if (window === window.top) {', '    if (false) {');
    const probe = `
        getSeoulNow = () => new Date(2026,7,13,12);
        attendanceQueryRange = {startDate:'20260810',endDate:'20260814'};
        const leave = toAttendanceRecord({WkDate:'20260814',WeekName:'금',
            SMStatusName:'무급휴가',WkItemName:'병가(무급)',DayTypeName:'근무일',PaidWkCnt:0});
        const records = ['20260810','20260811','20260812','20260813'].map((date,i) =>
            toAttendanceRecord({WkDate:date,WeekName:['월','화','수','목'][i],
                BeginTimeN:'0900',EndTimeN:i===3?'':'1800',PaidWkCnt:0}));
        records.push(leave);
        const summary = calculateTodaySummary(records);
        const missing = toAttendanceRecord({WkDate:'20260812',WeekName:'수',WkItemName:'무단결근'});
        globalThis.result = {html:createAttendanceRow(leave),last:summary.lastWorkDate,
            target:summary.weeklyRequiredMinutes,required:summary.requiredTodayMinutes,
            departure:summary.availableCheckOutTime,missingTarget:calculateRequiredMinutes(missing),
            annualTarget:calculateRequiredMinutes(toAttendanceRecord({WkDate:'20260812',WkItemName:'연차(일)'})),
            halfTarget:calculateRequiredMinutes(toAttendanceRecord({WkDate:'20260812',WkItemName:'반차',PaidWkCnt:4}))};
    `;
    const context = {window:{},console};
    vm.runInNewContext(code.replace(/\}\)\(\);\s*$/,probe+'\n})();'),context);
    assert.match(context.result.html,/병가\(무급\)/);
    assert.doesNotMatch(context.result.html,/-8시간/);
    assert.match(context.result.html,/data-day-value="overtime"[\s\S]*?>\s*-\s*<\/strong>/);
    assert.equal(context.result.last,'20260813');
    assert.equal(context.result.target,1920);
    assert.equal(context.result.required,480);
    assert.equal(context.result.departure,'18:00');
    assert.equal(context.result.missingTarget,480);
    assert.equal(context.result.annualTarget,0);
    assert.equal(context.result.halfTarget,240);
});
test('unpaid sick leave is excluded from daily and weekly requirements without paid credit', () => {
    const code = source.replace('    injectApiInterceptor();', '')
        .replace('    if (window === window.top) {', '    if (false) {');
    const probe = `
        attendanceQueryRange = {startDate:'20260810',endDate:'20260814'};
        const records = ['20260810','20260811','20260812','20260813','20260814'].map((date,i) =>
            toAttendanceRecord({WkDate:date,WeekName:['월','화','수','목','금'][i],
                SMStatusName:i===3?'무급휴가':'근무',WkItemName:i===3?'병가(무급)':'',
                BeginTimeN:i===3?'':'0900',EndTimeN:i===3?'':'1800',PaidWkCnt:0}));
        globalThis.result = {
            required:calculateRequiredMinutes(records[3]),
            paid:records[3].paidWorkMinutes,
            work:getEffectiveWorkMinutes(records[3],new Date(2026,7,14)),
            week:calculateWeekSummary(records,'20260810',new Date(2026,7,14))
        };
    `;
    const context = {window:{},console};
    vm.runInNewContext(code.replace(/\}\)\(\);\s*$/,probe+'\n})();'),context);
    assert.equal(context.result.required,0);
    assert.equal(context.result.paid,0);
    assert.equal(context.result.work,0);
    assert.equal(context.result.week.requiredWorkMinutes,1920);
    assert.equal(context.result.week.overtimeMinutes,0);
});
function scenario(end, worked = 480) {
    const code = source.replace('    injectApiInterceptor();', '')
        .replace('    if (window === window.top) {', '    if (false) {');
    const probe = `
        getSeoulNow = () => new Date(2026, 9, 21, 12);
        attendanceQueryRange = {startDate:'20261019',endDate:'${end}'};
        const records = ['20261019','20261020'].map(workDate => ({
            workDate,checkInTime:'09:00',checkOutTime:'18:00',paidWorkMinutes:0
        }));
        getEffectiveWorkMinutes = () => ${worked};
        globalThis.result = calculateTodaySummary(records);
    `;
    const context = {window:{}, console};
    vm.runInNewContext(code.replace(/\}\)\(\);\s*$/, probe + '\n})();'), context);
    return context.result;
}
test('Wednesday ending partial query is not a last working day', () => {
    const result = scenario('20261021');
    assert.equal(result.lastWorkDate, null);
    assert.equal(result.requiredTodayMinutes, 480);
});
test('full week keeps Friday as last working day', () => {
    assert.equal(scenario('20261023').lastWorkDate, '20261023');
});

test('daily annual leave with missing ERP paid hours requires no work', () => {
    const code = source.replace('    injectApiInterceptor();', '')
        .replace('    if (window === window.top) {', '    if (false) {');
    const probe = `
        globalThis.results = [
            {WkItemName:'연차(일)',PaidWkCnt:0},
            {WkItemName:'연차(일)'},
            {WkItemName:'연차(일)',PaidWkCnt:7.5},
            {WkItemName:'연차(시간)',PaidWkCnt:2},
            {WkItemName:'반차',PaidWkCnt:4},
            {WkItemName:'무급휴가',PaidWkCnt:0}
        ].map(row => {
            const record = toAttendanceRecord({...row,WkDate:'20261117',WeekName:'화'});
            return [record.paidWorkMinutes,calculateRequiredMinutes(record)];
        });
    `;
    const context = {window:{}, console};
    vm.runInNewContext(code.replace(/\}\)\(\);\s*$/, probe + '\n})();'), context);
    assert.deepEqual(JSON.parse(JSON.stringify(context.results)),
        [[480,0],[480,0],[450,30],[120,360],[240,240],[0,0]]);
});

test('reported November annual leave fixes weekly totals and export for both statuses', () => {
    for (const status of ['근무', '유급휴가']) {
        const code = source.replace('    injectApiInterceptor();', '')
            .replace('    if (window === window.top) {', '    if (false) {');
        const probe = `
            getSeoulNow = () => new Date(2026,10,20,12);
            attendanceQueryRange = {startDate:'20261116',endDate:'20261120'};
            const raw = [
                {WkDate:'20261116',WeekName:'월',BeginTimeN:'0835',EndTimeN:'1756'},
                {WkDate:'20261117',WeekName:'화',WkItemName:'연차(일)',SMStatusName:'${status}',PaidWkCnt:0},
                {WkDate:'20261118',WeekName:'수',BeginTimeN:'0812',EndTimeN:'1849'},
                {WkDate:'20261119',WeekName:'목',BeginTimeN:'0817',EndTimeN:'1717'},
                {WkDate:'20261120',WeekName:'금'}
            ];
            const records = raw.map(toAttendanceRecord);
            const week = calculateWeekSummary(records,'20261116',getSeoulNow());
            const exported = createAttendanceImportRecord(records[1]);
            globalThis.result = {target:week.requiredWorkMinutes,total:week.totalWorkMinutes,
                overtime:week.overtimeMinutes,exported};
        `;
        const context = {window:{},console:{debug(){}}};
        vm.runInNewContext(code.replace(/\}\)\(\);\s*$/, probe+'\n})();'),context);
        assert.equal(context.result.target,1920);
        assert.equal(context.result.total,1558);
        assert.equal(context.result.overtime,118);
        assert.equal(context.result.exported.workType,'annual');
        assert.equal(context.result.exported.paidWorkHours,8);
        assert.equal(context.result.exported.workDate,'2026-11-17');
    }
});

test('exact work / daily annual leave / weekday labels never deduct eight hours', () => {
    for (const paid of [0, undefined, '0', null, '']) {
        const code = source.replace('    injectApiInterceptor();', '')
            .replace('    if (window === window.top) {', '    if (false) {');
        const probe = `
            const row = {WkDate:'20261117',WeekName:'화',SMStatusName:'근무',
                WkItemName:'연차(일)',DayTypeName:'근무일',PaidWkCnt:${JSON.stringify(paid) ?? 'undefined'}};
            const record = toAttendanceRecord(row);
            globalThis.result = {paid:record.paidWorkMinutes,
                required:calculateRequiredMinutes(record),
                worked:getEffectiveWorkMinutes(record,new Date(2026,10,20)),
                text:createStatusText(record),vacation:record.isVacation};
        `;
        const context = {window:{},console};
        vm.runInNewContext(code.replace(/\}\)\(\);\s*$/,probe+'\n})();'),context);
        assert.equal(context.result.paid,480);
        assert.equal(context.result.required,0);
        assert.equal(context.result.worked,0);
        assert.equal(context.result.worked-context.result.required,0);
        assert.equal(context.result.vacation,true);
        assert.match(context.result.text,/근무.*연차\(일\).*근무일.*유급 8시간/);
    }
});
