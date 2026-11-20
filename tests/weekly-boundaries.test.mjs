import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source = readFileSync(new URL('../park-erp-viewer.user.js', import.meta.url), 'utf8');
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
        [[480,0],[480,0],[450,30],[120,360],[240,240],[0,480]]);
});
