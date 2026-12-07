// ==UserScript==
// @name         Park ERP 근태 맞춤 보기
// @namespace    attendance-viewer
// @version      6.4.13
// @description  Park ERP 근무내역을 실시간 오늘 상태와 주차별 요약으로 표시합니다.
// @match        *://erp.parksystems.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
    "use strict";

    const EVENT_NAME = "ERP_ATTENDANCE_DATA_RECEIVED";
    const BRIDGE_MESSAGE_TYPE = "ERP_ATTENDANCE_DATA_BRIDGE";
    const BUTTON_ID = "attendance-viewer-button";
    const PANEL_ID = "attendance-viewer-panel";
    const STYLE_ID = "attendance-viewer-style";
    const CURRENT_VERSION = "6.4.13";
    const LATEST_SCRIPT_META_URL =
        "https://update.greasyfork.org/scripts/589938/Park%20ERP%20%EA%B7%BC%ED%83%9C%20%EB%A7%9E%EC%B6%A4%20%EB%B3%B4%EA%B8%B0.meta.js";
    const UPDATE_CHECK_CACHE_KEY =
        "attendance-viewer-greasyfork-update-check";
    const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
    const ATTENDANCE_SITE_ORIGIN =
        "https://attendance-tracker.higwon2.workers.dev";
    const ATTENDANCE_IMPORT_URL =
        `${ATTENDANCE_SITE_ORIGIN}/import/erp`;

    const STANDARD_WORK_MINUTES = 8 * 60;
    const DEFAULT_BREAK_MINUTES = 60;

    let attendanceRecords = [];
    let attendanceQueryRange = null;
    let calculatorStartTime = "09:00";
    let departureOutsideClickBound = false;
    let updateCheckStarted = false;
    let attendanceImportWindow = null;
    let pendingAttendanceImportPayload = null;

    injectApiInterceptor();

    if (window === window.top) {
        initializeUserInterface();
    }

    function injectApiInterceptor() {
        const script = document.createElement("script");

        script.textContent = `
            (() => {
                const EVENT_NAME = "${EVENT_NAME}";
                const BRIDGE_MESSAGE_TYPE = "${BRIDGE_MESSAGE_TYPE}";
                let lastGridFingerprint = "";
                let emptyGridPolls = 0;

                if (window.__attendanceViewerInterceptorInstalled) {
                    return;
                }

                window.__attendanceViewerInterceptorInstalled = true;

                const originalOpen = XMLHttpRequest.prototype.open;
                const originalSend = XMLHttpRequest.prototype.send;

                XMLHttpRequest.prototype.open = function(method, url, ...args) {
                    this.__attendanceViewerUrl = String(url ?? "");
                    return originalOpen.call(this, method, url, ...args);
                };

                XMLHttpRequest.prototype.send = function(body) {
                    this.__attendanceViewerRequestBody = body;

                    this.addEventListener("load", function() {
                        try {
                            const request = parseRepeatedJson(
                                this.__attendanceViewerRequestBody
                            );
                            const response = parseRepeatedJson(this.responseText);

                            publishAttendanceResponse(request, response);
                        } catch (error) {
                            // JSON이 아닌 일반 응답은 무시합니다.
                        }
                    });

                    return originalSend.call(this, body);
                };

                if (typeof window.fetch === "function") {
                    const originalFetch = window.fetch;

                    window.fetch = async function(...args) {
                        const response = await originalFetch.apply(this, args);

                        response.clone().text().then(text => {
                            try {
                                publishAttendanceResponse(
                                    args[1]?.body,
                                    parseRepeatedJson(text)
                                );
                            } catch {
                                // JSON이 아닌 일반 응답은 무시합니다.
                            }
                        });

                        return response;
                    };
                }

                // 최신 ERP는 조회 결과를 응답 객체로 노출하지 않고
                // SpreadJS 캔버스의 내부 데이터 모델에만 보관하기도 합니다.
                // 네트워크 감지를 보조 수단으로 유지하되, 화면에 실제로
                // 바인딩된 데이터를 주기적으로 읽어 가장 확실한 값을 전달합니다.
                window.setInterval(publishAttendanceGrid, 750);
                window.addEventListener("load", publishAttendanceGrid);

                function publishAttendanceGrid() {
                    try {
                        const snapshot = readAttendanceGrid();

                        if (!snapshot) {
                            return;
                        }
                        if (snapshot.Rows.length === 0) {
                            if (++emptyGridPolls < 3) return;
                        } else {
                            emptyGridPolls = 0;
                        }

                        const fingerprint = JSON.stringify([snapshot, readQueryRange()]);

                        if (fingerprint === lastGridFingerprint) {
                            return;
                        }

                        lastGridFingerprint = fingerprint;
                        publishAttendanceResponse(
                            null,
                            { Tables: [snapshot] }
                        );

                        console.log(
                            "[근태 맞춤 보기] ERP 그리드 " +
                            snapshot.Rows.length +
                            "건 감지"
                        );
                    } catch (error) {
                        console.debug(
                            "[근태 맞춤 보기] ERP 그리드 확인 대기",
                            error
                        );
                    }
                }

                function readAttendanceGrid() {
                    const sheetElement = document.querySelector("#SS1");
                    const spreadElement = document.querySelector("#SS1_c");

                    if (!sheetElement || !spreadElement) {
                        return null;
                    }

                    const columns = Array.from(
                        sheetElement.querySelectorAll(
                            "item[datafield][datablock='DataBlock1']"
                        )
                    ).map(item => item.getAttribute("datafield"));

                    if (!columns.includes("WkDate")) {
                        return null;
                    }

                    // K-System이 시트 DOM 요소에 공개하는 수집 API입니다.
                    // Spread 인스턴스는 Angular 지시문 지역변수이므로
                    // window.Spread보다 이 경로를 우선 사용해야 합니다.
                    // ERP 2026-10 업데이트에서 GetAllData가 참조하는
                    // currSheet 전역 초기화가 누락되었습니다. 실제 화면은
                    // 단일 DataBlock 시트이므로 첫 시트를 명시해 공개 API가
                    // 정상적으로 현재 조회 결과를 반환하도록 보완합니다.
                    if (typeof window.currSheet === "undefined") {
                        window.currSheet = 0;
                    }

                    const publicDataSet = sheetElement.GetAllData?.();
                    const publicTable = normalizePublicDataSet(
                        publicDataSet,
                        columns
                    );

                    if (publicTable) {
                        return publicTable;
                    }

                    const spread = getSpreadInstance(spreadElement);
                    const sheet = spread?.getActiveSheet?.();

                    if (!sheet) {
                        return null;
                    }

                    const dataSource = sheet.getDataSource?.();
                    const sourceRows = normalizeGridDataSource(dataSource);

                    if (sourceRows.length > 0) {
                        return {
                            Columns: columns,
                            Rows: sourceRows
                                .map(row => columns.map(column => row?.[column]))
                                .filter(row => hasWorkDate(columns, row))
                        };
                    }

                    const rowCount = Math.min(
                        Number(sheet.getRowCount?.()) || 0,
                        1000
                    );
                    const columnCount = Math.min(
                        Number(sheet.getColumnCount?.()) || columns.length,
                        columns.length
                    );
                    const rows = [];

                    for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
                        const row = columns.map((column, columnIndex) =>
                            columnIndex < columnCount
                                ? sheet.getValue?.(rowIndex, columnIndex)
                                : undefined
                        );

                        if (hasWorkDate(columns, row)) {
                            rows.push(row);
                        }
                    }

                    return { Columns: columns, Rows: rows };
                }

                function normalizePublicDataSet(dataSet, fallbackColumns) {
                    const tables = Array.from(dataSet?.Tables ?? []);

                    for (const table of tables) {
                        const rawColumns = Array.from(table?.Columns ?? []);
                        const columns = rawColumns.length > 0
                            ? rawColumns.map(column =>
                                typeof column === "string"
                                    ? column
                                    : column?.ColumnName ??
                                      column?.Name ??
                                      column?.DataField ??
                                      column?.dataField
                            )
                            : fallbackColumns;
                        const rows = Array.from(table?.Rows ?? []);

                        if (
                            columns.includes("WkDate")
                        ) {
                            return {
                                Columns: columns,
                                Rows: rows.filter(row =>
                                    hasWorkDate(columns, row)
                                )
                            };
                        }
                    }

                    return null;
                }

                function getSpreadInstance(element) {
                    const globalCandidates = [
                        window.Spread,
                        window.spread
                    ];
                    const globalInstance = globalCandidates.find(candidate =>
                        typeof candidate?.getActiveSheet === "function"
                    );

                    if (globalInstance) {
                        return globalInstance;
                    }

                    const jquery = window.jQuery;

                    if (typeof jquery !== "function") {
                        return null;
                    }

                    const target = jquery(element);
                    const dataCandidates = [
                        target.data?.("spread"),
                        target.data?.("gcSpread"),
                        target.data?.("wijspread")
                    ];

                    const dataInstance = dataCandidates.find(candidate =>
                        typeof candidate?.getActiveSheet === "function"
                    );

                    if (dataInstance) {
                        return dataInstance;
                    }

                    try {
                        return target.wijspread?.("spread") ?? null;
                    } catch {
                        return null;
                    }
                }

                function normalizeGridDataSource(dataSource) {
                    if (Array.isArray(dataSource)) {
                        return dataSource;
                    }

                    const candidates = [
                        dataSource?.sourceCollection,
                        dataSource?.items,
                        dataSource?.view
                    ];

                    return candidates.find(Array.isArray) ?? [];
                }

                function hasWorkDate(columns, row) {
                    const workDateIndex = columns.indexOf("WkDate");
                    const workDate = String(row?.[workDateIndex] ?? "");

                    return (
                        /^\\d{8}$/.test(workDate) ||
                        /^\\d{4}-\\d{2}-\\d{2}$/.test(workDate)
                    );
                }

                function parseRepeatedJson(value) {
                    let result = value;

                    for (let index = 0; index < 4; index++) {
                        if (typeof result !== "string") {
                            break;
                        }

                        const trimmed = result.trim();

                        if (!trimmed) {
                            break;
                        }

                        result = JSON.parse(trimmed);
                    }

                    return result;
                }

                function isAttendanceResponse(response) {
                    const tables = getResponseTables(response);

                    return tables.some(table =>
                        Array.isArray(table?.Columns) &&
                        table.Columns.includes("WkDate")
                    );
                }

                function getResponseTables(response) {
                    const candidates = [
                        response?.JSonData?.Tables,
                        response?.Tables,
                        response?.Result?.JSonData?.Tables,
                        response?.Result?.Tables,
                        response?.Data?.JSonData?.Tables,
                        response?.Data?.Tables
                    ];

                    return candidates.find(Array.isArray) ?? [];
                }

                function publishAttendanceResponse(request, response) {
                    if (!isAttendanceResponse(response)) {
                        return;
                    }

                    const detail = {
                        request: parseRepeatedJson(request),
                        response,
                        queryRange: readQueryRange()
                    };

                    window.dispatchEvent(
                        new CustomEvent(EVENT_NAME, { detail })
                    );

                    if (window !== window.top) {
                        window.top.postMessage(
                            {
                                type: BRIDGE_MESSAGE_TYPE,
                                detail
                            },
                            window.location.origin
                        );
                    }
                }

                function readQueryRange() {
                    const startDate = document.getElementById(
                        "datWkFrDate_dat"
                    )?.value;
                    const endDate = document.getElementById(
                        "datWkToDate_dat"
                    )?.value;

                    return { startDate, endDate };
                }

                console.log("[근태 맞춤 보기] 감지기 설치 완료");
            })();
        `;

        const target =
            document.documentElement ||
            document.head ||
            document.body;

        target.appendChild(script);
        script.remove();
    }

    function initializeUserInterface() {
        document.addEventListener("input", event => {
            if (event.target.id !== "attendance-calculator-start") return;
            calculatorStartTime = event.target.value;
            const output = document.getElementById("attendance-calculator-result");
            const minutes = Number(event.target.dataset.minutes);
            if (output) output.textContent = calculatorStartTime
                ? formatCalculatorDeparture(calculatorStartTime, minutes)
                : "--:--";
        });
        window.addEventListener(EVENT_NAME, event =>
            receiveAttendanceResponse(event.detail)
        );

        window.addEventListener("message", event => {
            if (
                event.origin !== window.location.origin ||
                event.data?.type !== BRIDGE_MESSAGE_TYPE
            ) {
                return;
            }

            receiveAttendanceResponse(event.data.detail);
        });

        document.addEventListener("DOMContentLoaded", ensureUserInterface);
        window.addEventListener("load", ensureUserInterface);
        window.addEventListener("resize", keepPanelInViewport);
        window.addEventListener("message", handleAttendanceImportMessage);

        setInterval(ensureUserInterface, 1500);

        // 현재 시각, 퇴근 가능 상태를 ERP 재조회 없이 실시간 갱신합니다.
        setInterval(() => {
            updateLiveTodayStatus();
            updateLiveWeekStatus();
        }, 1000);
    }

    function receiveAttendanceResponse(detail) {
        try {
            attendanceRecords = extractAttendanceRecords(
                detail?.response
            );
            attendanceQueryRange = normalizeQueryRange(
                detail?.queryRange,
                attendanceRecords
            );

            ensureUserInterface();
            updateButton();
            renderPanel();
        } catch (error) {
            console.error("[근태 맞춤 보기] 데이터 변환 실패", error);
        }
    }

    function normalizeQueryRange(range, records) {
        const normalize = value => {
            const text = String(value ?? "").replace(/-/g, "");
            return /^\d{8}$/.test(text) ? text : null;
        };
        const recordDates = records
            .map(record => normalize(record.workDate))
            .filter(Boolean)
            .sort();

        const startDate = normalize(range?.startDate) ?? recordDates[0];

        const endDate = normalize(range?.endDate) ?? recordDates.at(-1);

        if (!startDate || !endDate || startDate > endDate) {
            return null;
        }

        return { startDate, endDate };
    }

    function ensureUserInterface() {
        createStyles();
        createButton();
        createPanel();
        checkForUpdates();
    }

    async function checkForUpdates() {
        if (updateCheckStarted) {
            return;
        }

        updateCheckStarted = true;

        try {
            const cachedUpdate = readCachedUpdateCheck();

            if (
                cachedUpdate &&
                Date.now() - cachedUpdate.checkedAt <
                    UPDATE_CHECK_INTERVAL_MS
            ) {
                showAvailableUpdate(cachedUpdate.latestVersion);
                return;
            }

            const response = await fetch(
                LATEST_SCRIPT_META_URL,
                {
                    cache: "no-store"
                }
            );

            if (!response.ok) {
                throw new Error(
                    `최신 버전 조회 HTTP ${response.status}`
                );
            }

            const source = await response.text();

            if (!source) {
                throw new Error("최신 버전 소스가 비어 있습니다.");
            }
            const latestVersion = source.match(
                /^\/\/\s*@version\s+([^\s]+)$/m
            )?.[1];

            if (!latestVersion) {
                throw new Error("Greasy Fork 버전 정보를 찾지 못했습니다.");
            }

            writeCachedUpdateCheck(latestVersion);

            console.debug(
                "[근태 맞춤 보기] 버전 확인",
                {
                    currentVersion: CURRENT_VERSION,
                    latestVersion
                }
            );

            showAvailableUpdate(latestVersion);
        } catch (error) {
            console.debug(
                "[근태 맞춤 보기] 최신 버전 확인 실패",
                error
            );
        }
    }

    function showAvailableUpdate(latestVersion) {
        if (
            !latestVersion ||
            compareVersions(latestVersion, CURRENT_VERSION) <= 0
        ) {
            return;
        }

        const updateLink = document.getElementById(
            "attendance-viewer-update-link"
        );

        if (!updateLink) {
            return;
        }

        updateLink.innerHTML = `새 버전 v${latestVersion} 설치하기 <span aria-hidden="true">↗</span>`;
        updateLink.hidden = false;

        const refreshHint = document.getElementById(
            "attendance-viewer-update-refresh-hint"
        );

        if (refreshHint) {
            refreshHint.hidden = false;
        }
    }

    function readCachedUpdateCheck() {
        try {
            const cachedValue = JSON.parse(
                localStorage.getItem(UPDATE_CHECK_CACHE_KEY) || "null"
            );

            if (
                !cachedValue ||
                !Number.isFinite(cachedValue.checkedAt) ||
                typeof cachedValue.latestVersion !== "string"
            ) {
                return null;
            }

            return cachedValue;
        } catch {
            return null;
        }
    }

    function writeCachedUpdateCheck(latestVersion) {
        try {
            localStorage.setItem(
                UPDATE_CHECK_CACHE_KEY,
                JSON.stringify({
                    checkedAt: Date.now(),
                    latestVersion
                })
            );
        } catch {
            // 저장소를 사용할 수 없는 환경에서는 현재 실행 중에만 확인합니다.
        }
    }

    function compareVersions(left, right) {
        const leftParts = String(left)
            .split(".")
            .map(part => Number(part) || 0);
        const rightParts = String(right)
            .split(".")
            .map(part => Number(part) || 0);
        const length = Math.max(leftParts.length, rightParts.length);

        for (let index = 0; index < length; index++) {
            const difference =
                (leftParts[index] ?? 0) -
                (rightParts[index] ?? 0);

            if (difference !== 0) {
                return difference;
            }
        }

        return 0;
    }

    function createButton() {
        if (!document.body || document.getElementById(BUTTON_ID)) {
            return;
        }

        const button = document.createElement("button");

        button.id = BUTTON_ID;
        button.type = "button";
        button.textContent = "내 근태 보기";

        button.addEventListener("click", () => {
            document
                .getElementById(PANEL_ID)
                ?.classList.toggle("is-open");
        });

        document.body.appendChild(button);
    }

    function createPanel() {
        if (!document.body || document.getElementById(PANEL_ID)) {
            return;
        }

        const panel = document.createElement("section");

        panel.id = PANEL_ID;
        panel.innerHTML = `
            <header class="attendance-viewer-header">
                <div class="attendance-viewer-heading">
                    <div class="attendance-viewer-title-row">
                        <strong>내 출퇴근 기록</strong>
                        <span class="attendance-viewer-version">현재 v${CURRENT_VERSION}</span>
                        <a
                            id="attendance-viewer-update-link"
                            class="attendance-viewer-update-link"
                            href="https://greasyfork.org/ko/scripts/589938-park-erp-%EA%B7%BC%ED%83%9C-%EB%A7%9E%EC%B6%A4-%EB%B3%B4%EA%B8%B0"
                            target="_blank"
                            rel="noopener noreferrer"
                            hidden></a>
                        <span
                            id="attendance-viewer-update-refresh-hint"
                            class="attendance-viewer-update-refresh-hint"
                            hidden>
                            업데이트 후 새로고침
                        </span>
                    </div>
                    <p>ERP 조회 결과를 오늘 상태와 주차별 근무시간으로 정리합니다.</p>
                </div>

                <div class="attendance-viewer-header-actions">
                    <button
                        id="attendance-viewer-close"
                        type="button"
                        aria-label="닫기">
                        ×
                    </button>
                </div>
            </header>

            <main id="attendance-viewer-content">
                <div class="attendance-viewer-empty">
                    ERP에서 기간을 선택하고 조회를 눌러주세요.
                </div>
            </main>

            <footer class="attendance-viewer-footer">
                <button
                    id="attendance-viewer-import-button"
                    title="ERP 기록을 개인 기록 사이트에 반영합니다"
                    class="attendance-viewer-footer-link attendance-viewer-import-button attendance-viewer-import-primary"
                    type="button">
                    <span><strong>개인 기록에 동기화</strong></span>
                </button>

                <span class="attendance-viewer-footer-divider" aria-hidden="true"></span>

                <a
                    class="attendance-viewer-footer-link"
                    href="${ATTENDANCE_SITE_ORIGIN}"
                    target="_blank"
                    rel="noopener noreferrer">
                    <span><strong>개인 기록 사이트</strong> ↗</span>
                </a>

                <span class="attendance-viewer-footer-divider" aria-hidden="true"></span>

                <a
                    class="attendance-viewer-footer-link attendance-viewer-feedback-link"
                    href="https://greasyfork.org/ko/scripts/589938-park-erp-%EA%B7%BC%ED%83%9C-%EB%A7%9E%EC%B6%A4-%EB%B3%B4%EA%B8%B0/feedback#post-discussion"
                    target="_blank"
                    rel="noopener noreferrer">
                    <span class="attendance-viewer-footer-emoji" aria-hidden="true">🪲</span>
                    <span><strong>버그 제보</strong></span>
                </a>
            </footer>
        `;

        document.body.appendChild(panel);

        document
            .getElementById("attendance-viewer-close")
            ?.addEventListener("click", () => {
                panel.classList.remove("is-open");
            });

        const updateLink = document.getElementById(
            "attendance-viewer-update-link"
        );

        updateLink?.addEventListener("pointerdown", event => {
            event.stopPropagation();
        });

        updateLink?.addEventListener("click", event => {
            event.preventDefault();
            event.stopPropagation();
            window.open(
                updateLink.href,
                "_blank",
                "noopener,noreferrer"
            );
        });

        document
            .getElementById("attendance-viewer-import-button")
            ?.addEventListener("click", startAttendanceImport);

        enablePanelDragging(panel);
    }

    function startAttendanceImport() {
        const records = attendanceRecords
            .filter(isImportableWorkday)
            .map(createAttendanceImportRecord)
            .filter(Boolean);

        if (records.length === 0) {
            window.alert(
                "가져올 평일 근태 기록이 없습니다. 먼저 ERP에서 근태 조회를 실행해 주세요."
            );
            return;
        }

        pendingAttendanceImportPayload = {
            version: 1,
            source: "park-erp",
            exportedAt: new Date().toISOString(),
            records
        };

        console.debug("[근태 맞춤 보기] ERP 가져오기 payload", pendingAttendanceImportPayload);

        attendanceImportWindow = window.open(
            ATTENDANCE_IMPORT_URL,
            "attendance-erp-import",
            "width=760,height=820"
        );

        if (!attendanceImportWindow) {
            pendingAttendanceImportPayload = null;
            window.alert(
                "ERP 근태 가져오기 창이 차단되었습니다. 브라우저에서 팝업을 허용해 주세요."
            );
        }
    }

    function handleAttendanceImportMessage(event) {
        if (
            event.origin !== ATTENDANCE_SITE_ORIGIN ||
            event.source !== attendanceImportWindow
        ) {
            return;
        }

        const message = event.data;

        if (!message || typeof message !== "object") {
            return;
        }

        if (message.type === "ATTENDANCE_IMPORT_READY") {
            if (!pendingAttendanceImportPayload) {
                return;
            }

            attendanceImportWindow.postMessage(
                {
                    type: "ATTENDANCE_IMPORT_DATA",
                    payload: pendingAttendanceImportPayload
                },
                ATTENDANCE_SITE_ORIGIN
            );
            return;
        }

        if (message.type === "ATTENDANCE_IMPORT_RECEIVED") {
            return;
        }

        if (message.type === "ATTENDANCE_IMPORT_COMPLETED") {
            const created = Number(message.created) || 0;
            const updated = Number(message.updated) || 0;
            const unchanged = Number(message.unchanged) || 0;
            const conflicts = Number(message.conflicts) || 0;

            pendingAttendanceImportPayload = null;
            console.debug("[근태 맞춤 보기] ERP 가져오기 완료", {
                created,
                updated,
                unchanged,
                conflicts
            });
            return;
        }

        if (message.type === "ATTENDANCE_IMPORT_ERROR") {
            const text = String(
                message.message ||
                "ERP 근태 기록을 가져오지 못했습니다."
            );
            pendingAttendanceImportPayload = null;
            window.alert(text);
        }
    }

    function createAttendanceImportRecord(record) {
        const parsedDate = parseErpDate(record.workDate);

        if (!parsedDate) {
            return null;
        }

        const checkInTime = normalizeImportTime(record.checkInTime);
        const checkOutTime = normalizeImportTime(record.checkOutTime);
        const hasCheckTime = Boolean(checkInTime || checkOutTime);
        const paidMinutes = Number(record.paidWorkMinutes);
        const paidWorkHours = Number.isFinite(paidMinutes)
            ? Math.min(8, Math.max(0, paidMinutes / 60))
            : 0;

        let workType = "work";
        let isHoliday = false;

        if (record.isHoliday && !hasCheckTime) {
            workType = "holiday";
            isHoliday = true;
        } else if (record.isFullPaidLeave && !hasCheckTime) {
            workType = "annual";
        } else if (record.isHalfDay) {
            workType = "half";
        }

        const importRecord = {
            workDate: formatImportDate(parsedDate),
            checkInTime,
            checkOutTime,
            workType,
            paidWorkHours,
            workItemName: normalizeImportText(record.workItem, 200),
            statusName: normalizeImportText(record.status, 100),
            dayTypeName: normalizeImportText(record.dayType, 100),
            isHoliday
        };

        console.debug("[근태 맞춤 보기] ERP 가져오기 레코드", importRecord);
        return importRecord;
    }

    function isImportableWorkday(record) {
        const date = parseErpDate(record.workDate);

        if (!date || record.isHoliday) {
            return false;
        }

        const day = date.getDay();
        return day !== 0 && day !== 6;
    }

    function normalizeImportTime(value) {
        const text = String(value || "").trim();
        return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text)
            ? text
            : null;
    }

    function normalizeImportText(value, maxLength) {
        const text = String(value || "").trim();
        return text ? text.slice(0, maxLength) : null;
    }

    function enablePanelDragging(panel) {
        const header = panel.querySelector(".attendance-viewer-header");

        if (!header || header.dataset.dragReady === "true") {
            return;
        }

        header.dataset.dragReady = "true";

        let dragging = false;
        let pointerId = null;
        let offsetX = 0;
        let offsetY = 0;

        header.addEventListener("pointerdown", event => {
            if (event.button !== 0) {
                return;
            }

            if (event.target.closest("button, a")) {
                return;
            }

            const rect = panel.getBoundingClientRect();

            dragging = true;
            pointerId = event.pointerId;
            offsetX = event.clientX - rect.left;
            offsetY = event.clientY - rect.top;

            panel.style.setProperty("left", `${rect.left}px`, "important");
            panel.style.setProperty("top", `${rect.top}px`, "important");
            panel.style.setProperty("right", "auto", "important");
            panel.style.setProperty("bottom", "auto", "important");

            header.setPointerCapture(event.pointerId);
            document.body.classList.add("attendance-viewer-dragging");

            event.preventDefault();
        });

        header.addEventListener("pointermove", event => {
            if (!dragging || event.pointerId !== pointerId) {
                return;
            }

            const rect = panel.getBoundingClientRect();
            const maxLeft = Math.max(0, window.innerWidth - rect.width);
            const maxTop = Math.max(0, window.innerHeight - rect.height);

            const left = Math.max(
                0,
                Math.min(event.clientX - offsetX, maxLeft)
            );

            const top = Math.max(
                0,
                Math.min(event.clientY - offsetY, maxTop)
            );

            panel.style.setProperty("left", `${left}px`, "important");
            panel.style.setProperty("top", `${top}px`, "important");
        });

        const stopDragging = event => {
            if (!dragging || event.pointerId !== pointerId) {
                return;
            }

            dragging = false;
            pointerId = null;
            document.body.classList.remove("attendance-viewer-dragging");

            try {
                header.releasePointerCapture(event.pointerId);
            } catch {
                // 이미 해제된 경우 무시
            }
        };

        header.addEventListener("pointerup", stopDragging);
        header.addEventListener("pointercancel", stopDragging);
    }

    function keepPanelInViewport() {
        const panel = document.getElementById(PANEL_ID);

        if (!panel || !panel.classList.contains("is-open")) {
            return;
        }

        const rect = panel.getBoundingClientRect();
        const left = Math.max(
            0,
            Math.min(rect.left, window.innerWidth - rect.width)
        );
        const top = Math.max(
            0,
            Math.min(rect.top, window.innerHeight - rect.height)
        );

        panel.style.setProperty("left", `${left}px`, "important");
        panel.style.setProperty("top", `${top}px`, "important");
        panel.style.setProperty("right", "auto", "important");
        panel.style.setProperty("bottom", "auto", "important");
    }

    function updateButton() {
        const button = document.getElementById(BUTTON_ID);

        if (!button) {
            return;
        }

        const visibleCount = attendanceRecords.filter(
            record => !record.isWeekend
        ).length;

        button.textContent =
            visibleCount > 0
                ? `내 근태 보기 (${visibleCount})`
                : "내 근태 보기";
    }

    function renderPanel() {
        const content = document.getElementById(
            "attendance-viewer-content"
        );

        if (!content) {
            return;
        }

        const visibleRecords = attendanceRecords.filter(
            record => !record.isWeekend
        );

        if (visibleRecords.length === 0) {
            content.innerHTML = `
                <div class="attendance-viewer-empty">
                    표시할 평일 근태 기록이 없습니다.
                </div>
            `;
            return;
        }

        const weeks = groupRecordsByWeek(visibleRecords);
        const todaySummary = calculateTodaySummary(visibleRecords);

        content.innerHTML = `

            <div id="attendance-live-status">
                ${createTodayStatus(todaySummary)}
            </div>

            <div class="attendance-week-list">
                ${weeks.map(createWeekSection).join("")}
            </div>
        `;

        bindWeekToggleEvents();
        bindDepartureInfoEvent();
    }

    function updateLiveTodayStatus() {
        if (document.activeElement?.id === "attendance-calculator-start") return;
        const container = document.getElementById(
            "attendance-live-status"
        );

        if (!container || attendanceRecords.length === 0) {
            return;
        }

        const expanded =
            container.querySelector(".attendance-departure-card")
                ?.classList.contains("is-expanded") ?? false;
        const calculatorExpanded = Boolean(
            container.querySelector("#attendance-calculator-info")?.open
        );

        const visibleRecords = attendanceRecords.filter(
            record => !record.isWeekend
        );

        container.innerHTML = createTodayStatus(
            calculateTodaySummary(visibleRecords)
        );
        const calculatorInfo = container.querySelector("#attendance-calculator-info");
        if (calculatorInfo) calculatorInfo.open = calculatorExpanded;

        if (expanded) {
            container
                .querySelector(".attendance-departure-card")
                ?.classList.add("is-expanded");

            container
                .querySelector(".attendance-departure-info")
                ?.setAttribute("aria-expanded", "true");
        }

        bindDepartureInfoEvent();
    }

    function updateLiveWeekStatus() {
        if (attendanceRecords.length === 0) {
            return;
        }

        const now = getSeoulNow();
        const todayKey = formatDateKey(now);
        const weekStart = formatDateKey(getMonday(now));

        const card = document.querySelector(
            `.attendance-week-card[data-week-start="${weekStart}"]`
        );

        if (!card) {
            return;
        }

        const records = attendanceRecords.filter(record => {
            const date = parseErpDate(record.workDate);

            return (
                date &&
                formatDateKey(getMonday(date)) === weekStart &&
                !record.isWeekend
            );
        });

        const summary = calculateWeekSummary(
            records,
            weekStart,
            now
        );

        updateWeekMetric(
            card,
            "work",
            formatMinutes(summary.totalWorkMinutes),
            ""
        );

        updateWeekMetric(
            card,
            "required",
            getWeekAvailability(records,weekStart,now).full ? formatMinutes(summary.requiredWorkMinutes) : "확인 필요",
            ""
        );

        updateWeekMetric(
            card,
            "overtime",
            getWeekAvailability(records,weekStart,now).ready ? formatSignedMinutes(summary.overtimeMinutes) : "집계 중",
            getWeekAvailability(records,weekStart,now).ready ? getTimeStateClass(summary.overtimeMinutes) : ""
        );

        const todayRecord = records.find(
            record => record.workDate === todayKey
        );

        const row = card.querySelector(
            `.attendance-day-row[data-work-date="${todayKey}"]`
        );

        if (!todayRecord || !row) {
            return;
        }

        const effectiveWorkMinutes =
            getEffectiveWorkMinutes(todayRecord, now);

        const requiredMinutes =
            calculateRequiredMinutes(todayRecord);

        const isActiveToday =
            todayRecord.workDate === todayKey &&
            Boolean(todayRecord.checkInTime) &&
            !todayRecord.checkOutTime &&
            !todayRecord.isHoliday &&
            (
                !todayRecord.isVacation ||
                todayRecord.isHalfDay
            );

        const includedRequiredMinutes =
            isActiveToday
                ? Math.min(
                    effectiveWorkMinutes,
                    requiredMinutes
                )
                : requiredMinutes;

        const overtimeMinutes =
            effectiveWorkMinutes -
            includedRequiredMinutes;

        const workElement = row.querySelector(
            '[data-day-value="work"]'
        );

        const overtimeElement = row.querySelector(
            '[data-day-value="overtime"]'
        );

        if (workElement) {
            workElement.textContent =
                effectiveWorkMinutes > 0
                    ? formatMinutes(effectiveWorkMinutes)
                    : "-";
        }

        if (overtimeElement) {
            const isIncluded =
                isConfirmedRecord(
                    todayRecord,
                    todayKey
                );

            overtimeElement.textContent =
                isIncluded && requiredMinutes > 0
                    ? formatSignedMinutes(overtimeMinutes)
                    : "-";

            overtimeElement.classList.remove(
                "is-positive",
                "is-negative",
                "is-neutral"
            );

            if (isIncluded && requiredMinutes > 0) {
                overtimeElement.classList.add(
                    getTimeStateClass(overtimeMinutes)
                );
            }
        }
    }

    function updateWeekMetric(
        card,
        metric,
        value,
        valueClass
    ) {
        const element = card.querySelector(
            `[data-week-metric="${metric}"] strong`
        );

        if (!element) {
            return;
        }

        element.textContent = value;
        element.classList.remove(
            "is-positive",
            "is-negative",
            "is-neutral"
        );

        if (valueClass) {
            element.classList.add(valueClass);
        }
    }

    function getTodayStatusVisual(summary) {
        const badgeClass = String(summary.badgeClass || "is-muted");

        if (badgeClass.includes("is-working")) {
            return {
                kind: "working",
                iconClass: "is-working"
            };
        }

        if (badgeClass.includes("is-complete")) {
            return {
                kind: "complete",
                iconClass: "is-complete"
            };
        }

        if (badgeClass.includes("is-vacation")) {
            return {
                kind: "vacation",
                iconClass: "is-vacation"
            };
        }

        if (badgeClass.includes("is-holiday")) {
            return {
                kind: "holiday",
                iconClass: "is-holiday"
            };
        }

        return {
            kind: "unregistered",
            iconClass: "is-muted"
        };
    }

    function createTodayStatusIcon(kind) {
        if (kind === "working" || kind === "complete") {
            return `
                <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M9 4.5h6a1 1 0 0 1 1 1V7h2.5A2.5 2.5 0 0 1 21 9.5v8A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-8A2.5 2.5 0 0 1 5.5 7H8V5.5a1 1 0 0 1 1-1Zm1 2V7h4V6.5h-4ZM5 11v6.5c0 .3.2.5.5.5h13a.5.5 0 0 0 .5-.5V11h-5.2a1.8 1.8 0 0 1-3.6 0H5Z" />
                </svg>
            `;
        }

        if (kind === "vacation") {
            return `
                <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M7 4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.8a2 2 0 0 0-.6-1.4l-2.8-2.8A2 2 0 0 0 14.2 4H7Zm7 1.5V8h2.5L14 5.5ZM8 12h8v1.5H8V12Zm0 3h6v1.5H8V15Z" />
                </svg>
            `;
        }

        if (kind === "holiday") {
            return `
                <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M7 3h1.5v2H15V3h1.5v2H18a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h1V3ZM5.5 9v9c0 .3.2.5.5.5h12a.5.5 0 0 0 .5-.5V9h-13ZM8 11h3v3H8v-3Z" />
                </svg>
            `;
        }

        return `
            <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 3a9 9 0 1 1 0 18a9 9 0 0 1 0-18Zm0 4a1 1 0 0 0-1 1v5c0 .3.1.5.3.7l3 3 1.4-1.4-2.7-2.7V8a1 1 0 0 0-1-1Z" />
            </svg>
        `;
    }

    function createTodayStatus(summary) {
        const visual = getTodayStatusVisual(summary);
        const isWorking =
            Boolean(summary.todayRecord?.checkInTime) &&
            !summary.todayRecord?.checkOutTime &&
            !summary.todayRecord?.isHoliday &&
            (
                !summary.todayRecord?.isVacation ||
                summary.todayRecord?.isHalfDay
            );

        const todaySubtitle = isWorking
            ? `현재 근무시간 ${formatMinutes(
                summary.todayWorkMinutes
            )}`
            : summary.description;

        const readyBadge = summary.canLeaveNow
            ? `<em>지금 퇴근 가능</em>`
            : "";

        return `
            <section class="attendance-today">
                <div class="attendance-today-hero">
                    <div class="attendance-today-hero-left">
                        <div class="attendance-today-status-icon ${visual.iconClass}">
                            ${createTodayStatusIcon(visual.kind)}
                        </div>

                        <div class="attendance-today-hero-text">
                            <strong>
                                ${escapeHtml(summary.title)}
                            </strong>

                            <p>
                                ${escapeHtml(summary.description)}
                            </p>
                        </div>
                    </div>

                    <span class="attendance-today-badge ${summary.badgeClass}">
                        ${escapeHtml(summary.badge)}
                    </span>
                </div>

                ${createManualDepartureCalculator(summary)}
                <div class="attendance-today-cards">
                    ${createTodayCard(
                        "이번주 근무시간",
                        formatMinutes(summary.weeklyWorkMinutes)
                    )}

                    ${createTodayCard(
                        "이번주 초과근무",
                        summary.availability.ready ? formatSignedMinutes(summary.weeklyOvertimeMinutes) : "집계 중",
                        summary.availability.ready ? getTimeStateClass(summary.weeklyOvertimeMinutes) : ""
                    )}

                    ${createTodayCard(
                        "이번주 필요근무",
                        summary.availability.full ? formatMinutes(summary.weeklyRequiredMinutes) : "확인 필요"
                    )}

                    <article class="attendance-today-card attendance-departure-card ${
                        summary.canLeaveNow ? "is-ready" : ""
                    }">
                        <div class="attendance-departure-heading">
                            <span>퇴근 가능시간</span>
                            <button
                                type="button"
                                class="attendance-departure-info"
                                aria-label="퇴근 가능시간 계산 정보"
                                aria-expanded="false">i</button>
                        </div>

                        <div class="attendance-departure-value">
                            <strong class="${
                                summary.canLeaveNow
                                    ? "is-positive"
                                    : summary.availableCheckOutClass
                            }">
                                ${escapeHtml(summary.availableCheckOutTime)}
                            </strong>
                            ${readyBadge}
                        </div>

                        <div class="attendance-departure-details">
                            <div>
                                ${
                                    summary.availability.pending.length || summary.availability.missing.length
                                        ? '<p>이전 날짜의 조회 범위와 출퇴근 기록을 확인해 주세요. 주간 잔여시간 계산을 보류합니다.</p>'
                                        : summary.todayRecord &&
                                    summary.todayRecord.workDate === summary.lastWorkDate
                                        ? `
                                            <aside class="attendance-departure-guide">
                                                <strong>오늘은 이번 주 마지막 근무일입니다.</strong>
                                                <span>이번 주 남은 필요 근무시간을 적용했습니다.</span>
                                            </aside>
                                            <p><span>이번 주 필요 근무시간</span><b>${formatMinutes(summary.weeklyRequiredMinutes)}</b></p>
                                            <p><span>누적 근무시간</span><b>${formatMinutes(summary.priorWorkMinutes)}<em class="${getTimeStateClass(summary.priorOvertimeMinutes)}">${formatSignedMinutes(summary.priorOvertimeMinutes)}</em></b></p>
                                            <p><span>오늘 필요 근무시간</span><b>${formatMinutes(summary.requiredTodayMinutes)}</b></p>
                                            <p><span>오늘 출근시간</span><b>${summary.todayRecord?.checkInTime ?? "--:--"}</b></p>
                                            <p><span>최종 퇴근 가능시간</span><b>${escapeHtml(summary.availableCheckOutTime)}</b></p>
                                        `
                                        : `
                                            <aside class="attendance-departure-guide">
                                                <strong>오늘은 출근 시간부터 ${formatMinutes(summary.requiredTodayMinutes)} 근무 기준입니다.</strong>
                                            </aside>
                                            <p><span>출근시간</span><b>${summary.todayRecord?.checkInTime ?? "--:--"}</b></p>
                                            <p><span>필요 근무시간</span><b>${formatMinutes(summary.requiredTodayMinutes)}</b></p>
                                            <p><span>퇴근 가능시간</span><b>${escapeHtml(summary.availableCheckOutTime)}</b></p>
                                        `
                                }
                            </div>
                        </div>
                    </article>
                </div>
                ${createWeekAvailabilityNote(summary.availability)}
            </section>
        `;
    }

    function bindDepartureInfoEvent() {
        const button = document.querySelector(
            ".attendance-departure-info"
        );

        const card = button?.closest(
            ".attendance-departure-card"
        );

        if (
            !button ||
            !card ||
            button.dataset.bound === "true"
        ) {
            return;
        }

        button.dataset.bound = "true";

        button.addEventListener("click", event => {
            event.stopPropagation();

            const expanded = card.classList.toggle(
                "is-expanded"
            );

            button.setAttribute(
                "aria-expanded",
                String(expanded)
            );
        });

        card
            .querySelector(".attendance-departure-details")
            ?.addEventListener("click", event => {
                event.stopPropagation();
            });

        if (!departureOutsideClickBound) {
            departureOutsideClickBound = true;
            document.addEventListener("click", () => {
                document.querySelector(".attendance-departure-card")?.classList.remove("is-expanded");
                document.querySelector(".attendance-departure-info")?.setAttribute("aria-expanded", "false");
            });
        }
    }

    function createTodayCard(
        label,
        value,
        valueClass = "",
        icon = ""
    ) {
        return `
            <article class="attendance-today-card">
                <div class="attendance-card-heading">
                    <span class="attendance-card-icon" aria-hidden="true">
                        ${escapeHtml(icon)}
                    </span>
                    <span>${escapeHtml(label)}</span>
                </div>
                <strong class="${valueClass}">
                    ${escapeHtml(value)}
                </strong>
            </article>
        `;
    }

    function formatCalculatorDeparture(start, minutes) {
        const total = timeToMinutes(start) + minutes;
        return (total >= 1440 ? "다음 날 " : "") + addMinutesToTime(start, minutes);
    }

    function createManualDepartureCalculator(summary) {
        if (!summary.availability?.ready) return "";
        const now = getSeoulNow();
        const today = formatDateKey(now);
        const friday = formatDateKey(addDays(getMonday(now), 4));
        const monday = formatDateKey(getMonday(now));
        const record = summary.todayRecord;
        if (record?.checkInTime || record?.isHoliday || record?.isVacation ||
            today !== summary.lastWorkDate || !attendanceQueryRange ||
            attendanceQueryRange.startDate > monday || attendanceQueryRange.endDate < friday) return "";
        const priorDates = Array.from({length: 5}, (_, i) =>
            formatDateKey(addDays(getMonday(now), i))).filter(date => date < today);
        if (priorDates.some(date => !attendanceRecords.some(item =>
            item.workDate === date && !isMissingAttendanceRecord(item)))) return "";
        const minutes = summary.requiredTodayMinutes +
            (summary.requiredTodayMinutes > 0 ? DEFAULT_BREAK_MINUTES : 0);
        return `<div style="border-top:1px solid #e2eae7;padding:18px 0;margin-top:18px">
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:14px">
                <strong style="font-size:14px">예상 퇴근 시간 계산</strong>
                <details id="attendance-calculator-info" style="position:relative;font-size:12px;color:#7f8e86">
                    <summary aria-label="계산 안내" style="cursor:pointer;list-style:none;border:1px solid #d3dfd8;border-radius:50%;width:23px;height:23px;text-align:center;line-height:21px">i</summary>
                    <div style="position:absolute;left:-170px;top:30px;width:260px;padding:14px;background:white;border:1px solid #dce6e0;border-radius:11px;box-shadow:0 8px 25px #263d3020;z-index:3;line-height:1.8">
                        이번 주 마지막 근무일 기준<br>오늘 필요 근무 ${formatMinutes(summary.requiredTodayMinutes)} · 휴게 ${minutes > summary.requiredTodayMinutes ? "1시간" : "0분"}<br>입력값은 기록에 저장되지 않아요.
                    </div>
                </details>
            </div>
            <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap">
                <label style="width:150px;font-size:12px;color:#7f8e86">출근 시간
                <input id="attendance-calculator-start" type="time" value="${calculatorStartTime}" data-minutes="${minutes}"
                    style="display:block;width:100%;height:40px;margin-top:6px;padding:7px 10px;border:1px solid #c9dad1;border-radius:9px;background:white;color:#263a30;font-size:17px"></label>
                <span aria-hidden="true" style="color:#a4b1aa;padding-top:18px">→</span>
                <div style="flex:1;min-width:130px;font-size:12px;color:#7f8e86">예상 퇴근
                <output id="attendance-calculator-result" style="display:block;margin-top:6px;font-size:26px;font-weight:700;color:#16845e">${calculatorStartTime ? formatCalculatorDeparture(calculatorStartTime, minutes) : "--:--"}</output></div>
            </div>
        </div>`;
    }

    function createWeekSection(week) {
        const summary = calculateWeekSummary(
            week.records,
            week.startDate,
            getSeoulNow()
        );
        const sectionId = `attendance-week-${week.startDate}`;
        const availability = getWeekAvailability(week.records,week.startDate);

        return `
            <section
                class="attendance-week-card"
                data-expanded="false"
                data-week-start="${week.startDate}">
                <button
                    class="attendance-week-header"
                    type="button"
                    aria-expanded="false"
                    aria-controls="${sectionId}">
                    <div class="attendance-week-heading">
                        <span class="attendance-week-chevron">›</span>

                        <div>
                            <strong>
                                ${escapeHtml(
                                    createWeekTitle(
                                        week.startDate,
                                        week.endDate
                                    )
                                )}
                            </strong>

                            <span>
                                ${availability.current ? "이번 주 · 진행 중" : availability.full ? "전체 조회" : "일부 조회"} ·
                                기록 ${summary.recordedWorkDayCount}일
                            </span>
                        </div>
                    </div>

                    <div class="attendance-week-metrics">
                        ${createWeekMetric(
                            "총 근무",
                            formatMinutes(summary.totalWorkMinutes)
                        )}

                        ${createWeekMetric(
                            "필요",
                            availability.full ? formatMinutes(summary.requiredWorkMinutes) : "확인 필요"
                        )}

                        ${createWeekMetric(
                            "초과",
                            availability.ready ? formatSignedMinutes(summary.overtimeMinutes) : "집계 중",
                            availability.ready ? getTimeStateClass(summary.overtimeMinutes) : ""
                        )}
                    </div>
                </button>

                <div
                    id="${sectionId}"
                    class="attendance-day-list"
                    hidden>
                    ${week.records.map(createAttendanceRow).join("")}
                    ${createWeekAvailabilityNote(availability)}
                </div>
            </section>
        `;
    }

    function bindWeekToggleEvents() {
        document
            .querySelectorAll(".attendance-week-header")
            .forEach(header => {
                header.addEventListener("click", () => {
                    const card = header.closest(".attendance-week-card");
                    const bodyId = header.getAttribute("aria-controls");
                    const body = bodyId
                        ? document.getElementById(bodyId)
                        : null;

                    if (!card || !body) {
                        return;
                    }

                    const expanded =
                        header.getAttribute("aria-expanded") === "true";

                    header.setAttribute(
                        "aria-expanded",
                        String(!expanded)
                    );

                    card.dataset.expanded = String(!expanded);
                    body.hidden = expanded;
                });
            });
    }

    function createWeekMetric(label, value, valueClass = "") {
        const metricKey =
            label === "총 근무"
                ? "work"
                : label === "필요"
                    ? "required"
                    : "overtime";

        return `
            <div
                class="attendance-week-metric"
                data-week-metric="${metricKey}">
                <span>${escapeHtml(label)}</span>
                <strong class="${valueClass}">
                    ${escapeHtml(value)}
                </strong>
            </div>
        `;
    }

    function createAttendanceRow(record) {
        const now = getSeoulNow();
        const todayKey = formatDateKey(now);
        const effectiveWorkMinutes =
            getEffectiveWorkMinutes(record, now);

        const requiredMinutes =
            calculateRequiredMinutes(record);

        const isActiveToday =
            record.workDate === todayKey &&
            Boolean(record.checkInTime) &&
            !record.checkOutTime &&
            !record.isHoliday;

        const includedRequiredMinutes =
            isActiveToday
                ? Math.min(
                    effectiveWorkMinutes,
                    requiredMinutes
                )
                : requiredMinutes;

        const overtimeMinutes =
            effectiveWorkMinutes -
            includedRequiredMinutes;

        const hasTime =
            record.checkInTime ||
            record.checkOutTime;

        const isPastIncomplete = record.workDate < todayKey && requiredMinutes > 0 && !record.checkOutTime;
        const mainText = isPastIncomplete && record.checkInTime
            ? `${record.checkInTime} ~ 퇴근 미확인`
            : hasTime
            ? `${record.checkInTime ?? "--:--"} ~ ${record.checkOutTime ?? "--:--"}`
            : getNonWorkingLabel(record);

        const statusText = createStatusText(record);

        const rowClass = [
            record.isHoliday ? "is-holiday" : "",
            record.hasPaidLeave ? "is-vacation" : "",
            record.workDate === todayKey
                ? "is-today"
                : ""
        ]
            .filter(Boolean)
            .join(" ");

        const isConfirmed =
            isConfirmedRecord(
                record,
                todayKey
            );

        return `
            <article
                class="attendance-day-row ${rowClass}"
                data-work-date="${record.workDate}">
                <div class="attendance-day-date">
                    <strong>${formatMonthDay(record.workDate)}</strong>
                    <span>${escapeHtml(record.weekName)}</span>
                </div>

                <div class="attendance-day-time">
                    <strong>${escapeHtml(mainText)}</strong>
                    <span>${escapeHtml(statusText)}</span>
                </div>

                <div class="attendance-day-value">
                    <span>근무시간</span>
                    <strong data-day-value="work">
                        ${
                            isPastIncomplete ? "미확정" : effectiveWorkMinutes > 0
                                ? formatMinutes(effectiveWorkMinutes)
                                : "-"
                        }
                    </strong>
                </div>

                <div class="attendance-day-value">
                    <span>초과시간</span>
                    <strong
                        data-day-value="overtime"
                        class="${
                            isConfirmed && requiredMinutes > 0
                                ? getTimeStateClass(overtimeMinutes)
                                : ""
                        }">
                        ${
                            isConfirmed && requiredMinutes > 0
                                ? formatSignedMinutes(overtimeMinutes)
                                : "-"
                        }
                    </strong>
                </div>
            </article>
        `;
    }

    function extractAttendanceRecords(response) {
        const normalized = normalizeResponse(response);
        const table = getResponseTables(normalized).find(
            item =>
                Array.isArray(item?.Columns) &&
                item.Columns.includes("WkDate")
        );

        if (
            !Array.isArray(table?.Columns) ||
            !Array.isArray(table?.Rows)
        ) {
            console.warn(
                "[근태 맞춤 보기] 근태 데이터 테이블을 찾지 못했습니다.",
                normalized
            );

            return [];
        }

        return table.Rows
            .map(row => mapRow(table.Columns, row))
            .map(toAttendanceRecord)
            .filter(record => record.workDate)
            .sort((left, right) =>
                left.workDate.localeCompare(right.workDate)
            );
    }

    function getResponseTables(response) {
        const candidates = [
            response?.JSonData?.Tables,
            response?.Tables,
            response?.Result?.JSonData?.Tables,
            response?.Result?.Tables,
            response?.Data?.JSonData?.Tables,
            response?.Data?.Tables
        ];

        return candidates.find(Array.isArray) ?? [];
    }

    function normalizeResponse(value) {
        let result = value;

        for (let index = 0; index < 4; index++) {
            if (typeof result !== "string") {
                break;
            }

            const trimmed = result.trim();

            if (!trimmed) {
                break;
            }

            result = JSON.parse(trimmed);
        }

        return result;
    }

    function mapRow(columns, row) {
        return Object.fromEntries(
            columns.map((column, index) => [
                column,
                row[index]
            ])
        );
    }

    function getPaidWorkHours(row) {
        const value = Number(row.PaidWkCnt ?? 0);
        const labels = [row.WkItemName, row.SMStatusName, row.WkStatusName];
        const isDailyAnnualLeave = labels.some(label =>
            /^연차\s*[（(]\s*일\s*[）)]$/.test(String(label ?? "").trim())
        );
        if ((!Number.isFinite(value) || value === 0) && isDailyAnnualLeave) {
            return STANDARD_WORK_MINUTES / 60;
        }

        return Number.isFinite(value)
            ? Math.max(0, value)
            : 0;
    }

    function toAttendanceRecord(row) {
        const workHours = Number(
            row.OptWkCnt ??
            row.WkCnt ??
            0
        );

        const paidWorkHours =
            getPaidWorkHours(row);

        const parsedWorkDate = parseErpDate(row.WkDate);
        const workDate = parsedWorkDate
            ? formatDateKey(parsedWorkDate)
            : "";
        const weekName = String(row.WeekName || "");
        const workItem = String(row.WkItemName || "");
        const status = String(row.SMStatusName || "");
        const dayType = String(row.DayTypeName || "");
        const workStatus = String(row.WkStatusName || "");

        const isWeekend =
            weekName === "토" ||
            weekName === "일";

        const paidWorkMinutes =
            Number.isFinite(paidWorkHours)
                ? Math.round(paidWorkHours * 60)
                : 0;

        const hasPaidLeave =
            paidWorkMinutes > 0;

        const isFullPaidLeave =
            paidWorkMinutes >= STANDARD_WORK_MINUTES;

        const isPartialPaidLeave =
            paidWorkMinutes > 0 &&
            paidWorkMinutes < STANDARD_WORK_MINUTES;

        const isHalfDay =
            paidWorkMinutes === 4 * 60;

        const isVacation =
            hasPaidLeave ||
            containsAny(
                `${workItem} ${status} ${workStatus}`,
                [
                    "연차",
                    "휴가",
                    "반차",
                    "유급휴가"
                ]
            );

        const isHoliday =
            String(row.IsHoli) === "1" ||
            containsAny(
                `${dayType} ${workItem} ${status}`,
                [
                    "공휴일",
                    "휴일"
                ]
            );

        return {
            workDate,
            weekName,

            checkInTime: formatTime(
                row.BeginTimeN ||
                row.BegTime
            ),

            checkOutTime: formatTime(
                row.EndTimeN ||
                row.EndTime
            ),

            workMinutes:
                Number.isFinite(workHours)
                    ? Math.round(workHours * 60)
                    : 0,

            paidWorkMinutes,
            hasPaidLeave,
            isFullPaidLeave,
            isPartialPaidLeave,

            status,
            workStatus,
            dayType,
            workItem,
            isWeekend,
            isHoliday,
            isVacation,
            isHalfDay
        };
    }

    function createWeekAvailabilityNote(state) {
        let text = "";
        if (state.missing.length) text = state.missing.map(formatMonthDay).join(", ") + " 기록을 포함해 다시 조회해 주세요.";
        else if (state.pending.length) text = state.pending.map(formatMonthDay).join(", ") + " 출퇴근 기록이 미완료입니다. ERP 갱신 후 다시 조회해 주세요.";
        else if (!state.full && !state.current) text = "주간 계산을 위해 월~금 전체를 조회해 주세요.";
        return text ? `<p style="font-size:12px;color:#839188;margin:14px;line-height:1.6">ⓘ ${escapeHtml(text)}</p>` : "";
    }

    function getWeekAvailability(records, weekStartDate, now = getSeoulNow()) {
        const start = parseErpDate(weekStartDate);
        const dates = Array.from({length:5},(_,i)=>formatDateKey(addDays(start,i)));
        const today = formatDateKey(now);
        const current = weekStartDate === formatDateKey(getMonday(now));
        const byDate = new Map(records.map(record=>[record.workDate,record]));
        const covered = date => attendanceQueryRange && date >= attendanceQueryRange.startDate && date <= attendanceQueryRange.endDate;
        const full = dates.every(covered);
        const missing = dates.filter(date=>date < today && (!covered(date) || !byDate.has(date)));
        const pending = dates.filter(date=>date < today && covered(date) && byDate.has(date)).filter(date=>{
            const record=byDate.get(date);
            return calculateRequiredMinutes(record)>0 && (!record.checkInTime || !record.checkOutTime);
        });
        return {current,full,missing,pending,ready:full && !missing.length && !pending.length};
    }

    function groupRecordsByWeek(records) {
        const groups = new Map();

        for (const record of records) {
            const date = parseErpDate(record.workDate);

            if (!date) {
                continue;
            }

            const weekStart = getMonday(date);
            const weekEnd = addDays(weekStart, 6);
            const key = formatDateKey(weekStart);

            if (!groups.has(key)) {
                groups.set(key, {
                    startDate: formatDateKey(weekStart),
                    endDate: formatDateKey(weekEnd),
                    records: []
                });
            }

            groups.get(key).records.push(record);
        }

        return [...groups.values()].sort((left, right) =>
            left.startDate.localeCompare(right.startDate)
        );
    }

    function calculateTodaySummary(records) {
        const now = getSeoulNow();
        const todayKey = formatDateKey(now);
        const weekStart = getMonday(now);
        const weekStartKey = formatDateKey(weekStart);
        const weekDates = getQueriedWeekdayDates(
            weekStartKey,
            records
        );

        const recordsByDate = new Map(
            records.map(record => [
                record.workDate,
                record
            ])
        );

        const weeklyCalculation = calculateWeekSummary(
            records.filter(record =>
                weekDates.includes(record.workDate)
            ),
            weekStartKey,
            now
        );

        const todayRecord = recordsByDate.get(todayKey);
        const todayWorkMinutes = todayRecord
            ? getEffectiveWorkMinutes(todayRecord, now)
            : 0;

        const fullWeekDates = Array.from({length: 5}, (_, index) =>
            formatDateKey(addDays(weekStart, index)));
        const completeWeek = Boolean(attendanceQueryRange &&
            attendanceQueryRange.startDate <= fullWeekDates[0] &&
            attendanceQueryRange.endDate >= fullWeekDates[4]);
        const lastWorkDate = completeWeek ? [...fullWeekDates]
            .reverse()
            .find(date => {
                const record = recordsByDate.get(date);

                return (
                    record
                        ? calculateRequiredMinutes(record)
                        : STANDARD_WORK_MINUTES
                ) > 0;
            }) ?? null : null;

        const priorDates = weekDates.filter(
            date => date < todayKey
        );

        const priorWorkMinutes = priorDates.reduce(
            (sum, date) => {
                const record = recordsByDate.get(date);

                if (
                    !record ||
                    !isConfirmedRecord(record, todayKey)
                ) {
                    return sum;
                }

                return (
                    sum +
                    getEffectiveWorkMinutes(record, now)
                );
            },
            0
        );

        const priorRequiredMinutes = priorDates.reduce(
            (sum, date) => {
                const record = recordsByDate.get(date);

                if (
                    !record ||
                    !isConfirmedRecord(record, todayKey)
                ) {
                    return sum;
                }

                return (
                    sum +
                    calculateRequiredMinutes(record)
                );
            },
            0
        );

        const priorOvertimeMinutes =
            priorWorkMinutes -
            priorRequiredMinutes;

        const todayTarget = todayRecord
            ? calculateRequiredMinutes(todayRecord)
            : STANDARD_WORK_MINUTES;

        const requiredTodayMinutes =
            todayKey === lastWorkDate
                ? Math.max(
                    0,
                    weeklyCalculation.requiredWorkMinutes -
                    priorWorkMinutes
                )
                : todayTarget;

        let availableCheckOutTime = "--:--";
        let availableCheckOutClass = "";
        let canLeaveNow = false;
        if (todayKey === lastWorkDate && requiredTodayMinutes === 0) {
            availableCheckOutTime = "이번 주 기준 충족";
            availableCheckOutClass = "is-positive";
        }

        if (
            todayRecord?.checkInTime &&
            !todayRecord.isHoliday &&
            requiredTodayMinutes > 0
        ) {
            availableCheckOutTime = addMinutesToTime(
                todayRecord.checkInTime,
                requiredTodayMinutes +
                    DEFAULT_BREAK_MINUTES
            );

            const currentTime =
                `${String(now.getHours()).padStart(2, "0")}:` +
                `${String(now.getMinutes()).padStart(2, "0")}`;

            canLeaveNow =
                !todayRecord.checkOutTime &&
                compareTime(
                    currentTime,
                    availableCheckOutTime
                ) >= 0;

            if (
                canLeaveNow ||
                (
                    todayRecord.checkOutTime &&
                    compareTime(
                        todayRecord.checkOutTime,
                        availableCheckOutTime
                    ) >= 0
                )
            ) {
                availableCheckOutClass =
                    "is-positive";
            }
        }

        const common = {
            todayRecord,
            todayWorkMinutes,
            weeklyWorkMinutes:
                weeklyCalculation.totalWorkMinutes,
            weeklyOvertimeMinutes:
                weeklyCalculation.overtimeMinutes,
            weeklyRequiredMinutes:
                weeklyCalculation.requiredWorkMinutes,
            availableCheckOutTime,
            availableCheckOutClass,
            canLeaveNow,
            lastWorkDate,
            priorWorkMinutes,
            priorRequiredMinutes,
            priorOvertimeMinutes,
            todayTarget,
            requiredTodayMinutes
        };
        common.availability = getWeekAvailability(records,weekStartKey,now);
        if (todayKey === lastWorkDate && !common.availability.ready) {
            common.availableCheckOutTime = "계산 보류";
            common.canLeaveNow = false;
            common.availableCheckOutClass = "";
        }

        if (!todayRecord) {
            return {
                ...common,
                title: "오늘 기록이 없습니다",
                description:
                    "조회 기간에 오늘 날짜가 포함되어 있는지 확인하세요.",
                badge: "기록 없음",
                badgeClass: "is-muted"
            };
        }

        if (todayRecord.isHoliday) {
            return {
                ...common,
                title: getNonWorkingLabel(todayRecord),
                description:
                    "오늘은 필요 근무시간에 포함되지 않습니다.",
                badge: "공휴일",
                badgeClass: "is-holiday",
                availableCheckOutTime: "-",
                canLeaveNow: false
            };
        }

        if (
            todayRecord.isFullPaidLeave &&
            !todayRecord.checkInTime &&
            !todayRecord.checkOutTime
        ) {
            const leaveName =
                todayRecord.workItem ||
                todayRecord.status ||
                "유급휴가";

            return {
                ...common,
                title: leaveName,
                description:
                    `유급근무시간 ${formatMinutes(
                        todayRecord.paidWorkMinutes
                    )}이 반영되어 오늘 필요 근무시간은 없습니다.`,
                badge: leaveName,
                badgeClass: "is-vacation",
                availableCheckOutTime: "-",
                canLeaveNow: false
            };
        }

        if (
            todayRecord.checkInTime &&
            !todayRecord.checkOutTime
        ) {
            const paidDescription =
                todayRecord.paidWorkMinutes > 0
                    ? ` · 유급 ${formatMinutes(
                        todayRecord.paidWorkMinutes
                    )} 반영`
                    : "";

            return {
                ...common,
                title: `${todayRecord.checkInTime} 출근`,
                description: canLeaveNow
                    ? `퇴근 가능한 시간입니다${paidDescription}.`
                    : `${availableCheckOutTime}부터 퇴근할 수 있습니다${paidDescription}.`,
                badge: canLeaveNow
                    ? "퇴근 가능"
                    : "근무 중",
                badgeClass: canLeaveNow
                    ? "is-complete"
                    : "is-working"
            };
        }

        if (
            todayRecord.checkInTime &&
            todayRecord.checkOutTime
        ) {
            const paidDescription =
                todayRecord.paidWorkMinutes > 0
                    ? `, 유급 ${formatMinutes(
                        todayRecord.paidWorkMinutes
                    )} 반영`
                    : "";

            return {
                ...common,
                title:
                    `${todayRecord.checkInTime} ~ ${todayRecord.checkOutTime}`,
                description:
                    `오늘 ${formatMinutes(
                        todayWorkMinutes
                    )} 근무했습니다${paidDescription}.`,
                badge: "퇴근 완료",
                badgeClass: "is-complete",
                canLeaveNow: false
            };
        }

        if (todayRecord.hasPaidLeave) {
            const leaveName =
                todayRecord.workItem ||
                todayRecord.status ||
                "유급휴가";

            return {
                ...common,
                title: leaveName,
                description:
                    `유급근무시간 ${formatMinutes(
                        todayRecord.paidWorkMinutes
                    )}, 필요 근무시간 ${formatMinutes(
                        todayTarget
                    )}으로 반영됩니다.`,
                badge: leaveName,
                badgeClass: "is-vacation",
                availableCheckOutTime:
                    todayTarget > 0
                        ? "--:--"
                        : "-",
                canLeaveNow: false
            };
        }

        return {
            ...common,
            title: getNonWorkingLabel(todayRecord),
            description: createStatusText(todayRecord),
            badge: isMissingAttendanceRecord(todayRecord)
                ? "기록 없음"
                : "미등록",
            badgeClass: "is-muted"
        };
    }

    function isConfirmedRecord(
        record,
        todayKey
    ) {
        const isActiveToday =
            record.workDate === todayKey &&
            Boolean(record.checkInTime) &&
            !record.checkOutTime &&
            !record.isHoliday;

        const isCompletedWork =
            Boolean(record.checkInTime) &&
            Boolean(record.checkOutTime);

        return (
            isCompletedWork ||
            isActiveToday ||
            record.isHoliday ||
            record.isVacation ||
            record.paidWorkMinutes > 0
        );
    }

    function getEffectiveWorkMinutes(record, now) {
        if (!record.checkInTime) {
            return 0;
        }

        if (record.checkOutTime) {
            return calculateWorkMinutesFromTimes(
                record.checkInTime,
                record.checkOutTime
            );
        }

        if (record.workDate !== formatDateKey(now)) {
            return 0;
        }

        const currentTime =
            `${String(now.getHours()).padStart(2, "0")}:` +
            `${String(now.getMinutes()).padStart(2, "0")}`;

        return calculateLiveWorkMinutes(
            record.checkInTime,
            currentTime
        );
    }

    function calculateWorkMinutesFromTimes(
        checkInTime,
        checkOutTime
    ) {
        const elapsed = calculateElapsedMinutes(
            checkInTime,
            checkOutTime
        );

        if (elapsed <= 0) {
            return 0;
        }

        const breakMinutes =
            elapsed > 300
                ? DEFAULT_BREAK_MINUTES
                : 0;

        return Math.max(
            0,
            elapsed - breakMinutes
        );
    }

    function calculateLiveWorkMinutes(
        checkInTime,
        currentTime
    ) {
        const elapsed = calculateElapsedMinutes(
            checkInTime,
            currentTime
        );

        if (elapsed <= 0) {
            return 0;
        }

        const appliedBreakMinutes = Math.min(
            DEFAULT_BREAK_MINUTES,
            Math.max(0, elapsed - 240)
        );

        return Math.max(
            0,
            elapsed - appliedBreakMinutes
        );
    }

    function calculateElapsedMinutes(
        startTime,
        endTime
    ) {
        const startMinutes =
            timeToMinutes(startTime);

        let endMinutes =
            timeToMinutes(endTime);

        if (
            !Number.isFinite(startMinutes) ||
            !Number.isFinite(endMinutes)
        ) {
            return 0;
        }

        if (endMinutes < startMinutes) {
            endMinutes += 24 * 60;
        }

        return endMinutes - startMinutes;
    }

    function calculateWeekSummary(
        records,
        weekStartDate,
        now = getSeoulNow()
    ) {
        const recordsByDate = new Map(
            records.map(record => [
                record.workDate,
                record
            ])
        );

        const weekdayDates = getQueriedWeekdayDates(
            weekStartDate,
            records
        );

        const todayKey = formatDateKey(now);

        const requiredWorkMinutes =
            weekdayDates.reduce((sum, date) => {
                const record = recordsByDate.get(date);

                return (
                    sum +
                    (
                        record
                            ? calculateRequiredMinutes(record)
                            : STANDARD_WORK_MINUTES
                    )
                );
            }, 0);

        let totalWorkMinutes = 0;
        let includedRequiredMinutes = 0;

        for (const record of records) {
            if (!isConfirmedRecord(record, todayKey)) {
                continue;
            }

            const effectiveWorkMinutes =
                getEffectiveWorkMinutes(record, now);

            const target =
                calculateRequiredMinutes(record);

            const isActiveToday =
                record.workDate === todayKey &&
                Boolean(record.checkInTime) &&
                !record.checkOutTime &&
                !record.isHoliday &&
                (
                    !record.isVacation ||
                    record.isHalfDay
                );

            totalWorkMinutes +=
                effectiveWorkMinutes;

            includedRequiredMinutes +=
                isActiveToday
                    ? Math.min(
                        effectiveWorkMinutes,
                        target
                    )
                    : target;
        }

        return {
            totalWorkMinutes,
            requiredWorkMinutes,
            overtimeMinutes:
                totalWorkMinutes -
                includedRequiredMinutes,

            requiredDayCount: weekdayDates.filter(date => {
                const record = recordsByDate.get(date);

                return (
                    record
                        ? calculateRequiredMinutes(record)
                        : STANDARD_WORK_MINUTES
                ) > 0;
            }).length,

            recordedWorkDayCount: records.filter(
                record =>
                    isConfirmedRecord(
                        record,
                        todayKey
                    )
            ).length
        };
    }

    function getQueriedWeekdayDates(
        weekStartDate,
        records = []
    ) {
        const parsedWeekStart = parseErpDate(weekStartDate);

        if (!parsedWeekStart) {
            return records
                .filter(record => !record.isWeekend)
                .map(record => record.workDate);
        }

        const weekDates = Array.from(
            { length: 5 },
            (_, index) =>
                formatDateKey(addDays(parsedWeekStart, index))
        );

        const fallbackDates = records
            .map(record => record.workDate)
            .filter(Boolean)
            .sort();

        const rangeStart =
            attendanceQueryRange?.startDate ??
            fallbackDates[0];
        const rangeEnd =
            attendanceQueryRange?.endDate ??
            fallbackDates.at(-1);

        return weekDates.filter(date =>
            (!rangeStart || date >= rangeStart) &&
            (!rangeEnd || date <= rangeEnd)
        );
    }

    function isUnpaidLeave(record) {
        return [record?.status, record?.workItem, record?.workStatus].some(value => {
            const label = String(value ?? "").replace(/\s/g, "");
            return label === "무급휴가" || /^(?:병가|휴가)[（(]무급[）)]$/.test(label);
        });
    }

    function calculateRequiredMinutes(record) {
        if (!record) {
            return STANDARD_WORK_MINUTES;
        }

        if (
            record.isWeekend ||
            record.isHoliday ||
            isUnpaidLeave(record)
        ) {
            return 0;
        }

        const paidWorkMinutes = Math.max(
            0,
            Math.min(
                STANDARD_WORK_MINUTES,
                Number(record.paidWorkMinutes) || 0
            )
        );

        return Math.max(
            0,
            STANDARD_WORK_MINUTES -
                paidWorkMinutes
        );
    }

    function getNonWorkingLabel(record) {
        if (isMissingAttendanceRecord(record)) {
            return "기록 없음";
        }

        if (record.workItem) {
            return record.workItem;
        }

        if (record.isHoliday) {
            return "공휴일";
        }

        if (record.isVacation) {
            return record.isHalfDay
                ? "반차"
                : "연차";
        }

        if (record.status) {
            return record.status;
        }

        return "기록 없음";
    }

    function createStatusText(record) {
        if (isMissingAttendanceRecord(record)) {
            return "기록 없음";
        }

        const values = [
            record.status,
            record.workItem,
            record.dayType
        ].filter(Boolean);

        if (record.paidWorkMinutes > 0) {
            values.push(
                `유급 ${formatMinutes(
                    record.paidWorkMinutes
                )}`
            );
        }

        return [...new Set(values)].join(" · ");
    }

    function isMissingAttendanceRecord(
        record,
        todayKey = formatDateKey(getSeoulNow())
    ) {
        return (
            Boolean(record) &&
            record.workDate <= todayKey &&
            !record.checkInTime &&
            !record.checkOutTime &&
            record.paidWorkMinutes <= 0 &&
            !record.isHoliday &&
            !record.isVacation
        );
    }

    function createWeekTitle(startDate, endDate) {
        return `${formatWeekDate(startDate)} ~ ${formatWeekDate(endDate)}`;
    }

    function getTimeStateClass(minutes) {
        if (minutes > 0) {
            return "is-positive";
        }

        if (minutes < 0) {
            return "is-negative";
        }

        return "is-neutral";
    }

    function formatSignedMinutes(minutes) {
        const safeMinutes =
            Math.round(Number(minutes) || 0);

        if (safeMinutes === 0) {
            return "0분";
        }

        const sign =
            safeMinutes > 0 ? "+" : "-";

        return sign + formatMinutes(
            Math.abs(safeMinutes)
        );
    }

    function formatMinutes(totalMinutes) {
        const safeMinutes = Math.max(
            0,
            Math.round(Number(totalMinutes) || 0)
        );

        const hours = Math.floor(safeMinutes / 60);
        const minutes = safeMinutes % 60;

        if (hours === 0) {
            return `${minutes}분`;
        }

        if (minutes === 0) {
            return `${hours}시간`;
        }

        return `${hours}시간 ${minutes}분`;
    }

    function formatTime(value) {
        const text =
            String(value || "").replace(/\D/g, "");

        if (text.length !== 4) {
            return null;
        }

        return `${text.slice(0, 2)}:${text.slice(2, 4)}`;
    }

    function formatWeekDate(value) {
        const text =
            String(value || "").replace(/\D/g, "");

        if (text.length !== 8) {
            return value || "-";
        }

        return `${Number(text.slice(4, 6))}.${Number(
            text.slice(6, 8)
        )}`;
    }

    function formatMonthDay(value) {
        const text =
            String(value || "").replace(/\D/g, "");

        if (text.length !== 8) {
            return value || "-";
        }

        return `${Number(text.slice(4, 6))}월 ${Number(
            text.slice(6, 8)
        )}일`;
    }

    function parseErpDate(value) {
        const text =
            String(value || "").replace(/\D/g, "");

        if (text.length !== 8) {
            return null;
        }

        return new Date(
            Number(text.slice(0, 4)),
            Number(text.slice(4, 6)) - 1,
            Number(text.slice(6, 8))
        );
    }

    function getMonday(date) {
        const result = new Date(
            date.getFullYear(),
            date.getMonth(),
            date.getDate()
        );

        const day = result.getDay();
        const offset = day === 0 ? -6 : 1 - day;

        result.setDate(result.getDate() + offset);

        return result;
    }

    function addDays(date, days) {
        const result = new Date(
            date.getFullYear(),
            date.getMonth(),
            date.getDate()
        );

        result.setDate(result.getDate() + days);

        return result;
    }

    function formatDateKey(date) {
        return [
            date.getFullYear(),
            String(date.getMonth() + 1).padStart(2, "0"),
            String(date.getDate()).padStart(2, "0")
        ].join("");
    }

    function formatImportDate(date) {
        return [
            date.getFullYear(),
            String(date.getMonth() + 1).padStart(2, "0"),
            String(date.getDate()).padStart(2, "0")
        ].join("-");
    }

    function getSeoulNow() {
        const parts = new Intl.DateTimeFormat(
            "en-CA",
            {
                timeZone: "Asia/Seoul",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23"
            }
        ).formatToParts(new Date());

        const get = type =>
            parts.find(part => part.type === type)?.value ?? "0";

        return new Date(
            Number(get("year")),
            Number(get("month")) - 1,
            Number(get("day")),
            Number(get("hour")),
            Number(get("minute"))
        );
    }

    function timeToMinutes(value) {
        if (!value) {
            return 0;
        }

        const [hour, minute] =
            value.split(":").map(Number);

        return hour * 60 + minute;
    }

    function addMinutesToTime(value, minutes) {
        const total =
            (timeToMinutes(value) + minutes) % 1440;

        return `${String(
            Math.floor(total / 60)
        ).padStart(2, "0")}:${String(
            total % 60
        ).padStart(2, "0")}`;
    }

    function compareTime(left, right) {
        return (
            timeToMinutes(left) -
            timeToMinutes(right)
        );
    }

    function containsAny(value, candidates) {
        const text = String(value || "");

        return candidates.some(candidate =>
            text.includes(candidate)
        );
    }

    function escapeHtml(value) {
        return String(value ?? "")
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;")
            .replaceAll('"', "&quot;")
            .replaceAll("'", "&#039;");
    }

    function createStyles() {
        if (!document.head || document.getElementById(STYLE_ID)) {
            return;
        }

        const style = document.createElement("style");

        style.id = STYLE_ID;
        style.textContent = `
            body.attendance-viewer-dragging {
                user-select: none !important;
                cursor: grabbing !important;
            }

            #${BUTTON_ID} {
                position: fixed !important;
                right: 24px !important;
                bottom: 24px !important;
                z-index: 2147483646 !important;
                display: block !important;
                height: 44px !important;
                padding: 0 18px !important;
                border: 0 !important;
                border-radius: 12px !important;
                background: #17795b !important;
                color: #ffffff !important;
                font-family: Pretendard, "Noto Sans KR", Arial, sans-serif !important;
                font-size: 14px !important;
                font-weight: 700 !important;
                box-shadow: 0 8px 24px rgba(0, 0, 0, 0.24) !important;
                cursor: pointer !important;
            }

            #${BUTTON_ID}:hover {
                filter: brightness(1.06);
            }

            #${PANEL_ID} {
                position: fixed !important;
                top: 20px !important;
                right: 20px !important;
                z-index: 2147483647 !important;
                width: min(900px, calc(100vw - 40px)) !important;
                height: min(800px, calc(100vh - 40px)) !important;
                display: none !important;
                overflow: hidden !important;
                border: 1px solid #dde4e0 !important;
                border-radius: 18px !important;
                background: #f5f7f6 !important;
                color: #17201c !important;
                box-shadow: 0 18px 60px rgba(0, 0, 0, 0.32) !important;
                font-family: Pretendard, "Noto Sans KR", Arial, sans-serif !important;
            }

            #${PANEL_ID}.is-open {
                display: flex !important;
                flex-direction: column !important;
            }

            .attendance-viewer-header {
                display: flex;
                align-items: flex-start;
                justify-content: space-between;
                gap: 20px;
                flex: 0 0 auto;
                padding: 20px 22px;
                border-bottom: 1px solid #e1e7e4;
                background: #ffffff;
                cursor: grab;
                touch-action: none;
            }

            .attendance-viewer-header:active {
                cursor: grabbing;
            }

            .attendance-viewer-heading {
                min-width: 0;
            }

            .attendance-viewer-title-row {
                display: flex;
                align-items: center;
                gap: 8px;
            }

            .attendance-viewer-header strong {
                color: #17201c;
                font-size: 20px;
            }

            .attendance-viewer-version {
                display: inline-flex;
                align-items: center;
                height: 20px;
                padding: 0 7px;
                border: 1px solid #dfe6e2;
                border-radius: 999px;
                background: #f5f8f6;
                color: #7b8781;
                font-size: 11px;
                font-weight: 600;
                line-height: 1;
            }

            .attendance-viewer-header p {
                margin: 5px 0 0;
                color: #707b76;
                font-size: 13px;
            }

            .attendance-viewer-update-link {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                min-height: 24px;
                padding: 3px 9px;
                border: 1px solid #e7b95b;
                border-radius: 7px;
                background: #fff7df;
                color: #8a5700;
                font-size: 11px;
                font-weight: 700;
                line-height: 1.3;
                text-decoration: none;
                white-space: nowrap;
                cursor: pointer;
            }

            .attendance-viewer-update-link:hover {
                border-color: #e4bd6d;
                background: #fff1cf;
            }

            .attendance-viewer-update-link[hidden],
            .attendance-viewer-update-refresh-hint[hidden] {
                display: none;
            }

            .attendance-viewer-update-refresh-hint {
                color: #8b938f;
                font-size: 11px;
                font-weight: 600;
                white-space: nowrap;
            }

            .attendance-viewer-header-actions {
                display: flex;
                align-items: center;
                gap: 8px;
                flex: 0 0 auto;
            }

            .attendance-viewer-web-link {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                height: 30px;
                padding: 0 10px;
                border: 1px solid #d5e3dc;
                border-radius: 8px;
                background: #f7faf8;
                color: #17795b;
                font-size: 12px;
                font-weight: 700;
                text-decoration: none;
                white-space: nowrap;
            }

            .attendance-viewer-web-link:hover {
                border-color: #b9d5c8;
                background: #eef7f3;
            }

            #attendance-viewer-close {
                flex: 0 0 auto;
                width: 34px;
                height: 34px;
                border: 0;
                border-radius: 10px;
                background: #edf1ef;
                color: #53605a;
                font-size: 24px;
                line-height: 1;
                cursor: pointer;
            }

            #attendance-viewer-content {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
                padding: 20px;
            }

            .attendance-today {
                margin-bottom: 18px;
                padding: 20px;
                border: 1px solid #dce5e0;
                border-radius: 18px;
                background: #ffffff;
            }

            .attendance-today-title {
                display: flex;
                align-items: flex-start;
                justify-content: space-between;
                gap: 20px;
                margin-bottom: 16px;
            }

            .attendance-today-eyebrow {
                display: block;
                margin-bottom: 5px;
                color: #17795b;
                font-size: 12px;
                font-weight: 700;
            }

            .attendance-today-title strong {
                color: #17201c;
                font-size: 22px;
            }

            .attendance-today-title p {
                margin: 6px 0 0;
                color: #707b76;
                font-size: 13px;
            }

            .attendance-today-badge {
                flex: 0 0 auto;
                padding: 7px 11px;
                border-radius: 999px;
                font-size: 12px;
                font-weight: 700;
            }

            .attendance-today-badge.is-working {
                background: #e8f7f1;
                color: #17795b;
            }

            .attendance-today-badge.is-complete {
                background: #edf2ff;
                color: #4666ad;
            }

            .attendance-today-badge.is-holiday,
            .attendance-today-badge.is-vacation {
                background: #fff4da;
                color: #9a6a10;
            }

            .attendance-today-badge.is-muted {
                background: #eef1ef;
                color: #69736e;
            }

            .attendance-today-hero {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 18px;
                margin-bottom: 16px;
                padding: 14px 16px;
                border: 1px solid #e3e9e6;
                border-radius: 16px;
                background: #ffffff;
            }

            .attendance-today-hero-left {
                display: flex;
                align-items: center;
                gap: 14px;
                min-width: 0;
            }

            .attendance-today-status-icon {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                flex: 0 0 auto;
                width: 58px;
                height: 58px;
                border-radius: 50%;
            }

            .attendance-today-status-icon svg {
                width: 29px;
                height: 29px;
                fill: currentColor;
            }

            .attendance-today-status-icon.is-working {
                background: #e8f7f1;
                color: #17795b;
            }

            .attendance-today-status-icon.is-complete {
                background: #edf2ff;
                color: #4666ad;
            }

            .attendance-today-status-icon.is-vacation {
                background: #fff7e6;
                color: #ad7a14;
            }

            .attendance-today-status-icon.is-holiday {
                background: #fff4da;
                color: #9a6a10;
            }

            .attendance-today-status-icon.is-muted {
                background: #eef1ef;
                color: #717c77;
            }

            .attendance-today-hero-text {
                min-width: 0;
            }

            .attendance-today-hero-text strong {
                display: block;
                color: #17201c;
                font-size: 22px;
                line-height: 1.25;
            }

            .attendance-today-hero-text p {
                margin: 6px 0 0;
                color: #707b76;
                font-size: 13px;
                line-height: 1.45;
            }

            .attendance-today-badge {
                display: inline-flex;
                align-items: center;
                gap: 7px;
            }

            .attendance-today-badge::before {
                width: 7px;
                height: 7px;
                border-radius: 50%;
                background: currentColor;
                content: "";
            }

            .attendance-viewer-footer {
                display: flex;
                flex: 0 0 auto;
                align-items: center;
                gap: 14px;
                overflow-x: auto;
                padding: 12px 20px 14px;
                border-top: 1px solid #e5ebe7;
                background: #ffffff;
                white-space: nowrap;
            }

            .attendance-viewer-footer-link {
                display: inline-flex;
                align-items: center;
                gap: 7px;
                flex: 0 0 auto;
                color: #66726c;
                font-size: 12px;
                text-decoration: none;
            }


            .attendance-viewer-import-button {
                border: 0;
                padding: 0;
                background: transparent;
                font-family: inherit;
                cursor: pointer;
            }

            .attendance-viewer-import-primary {
                min-height: 30px;
                padding: 5px 10px;
                border: 1px solid #b9dfcf;
                border-radius: 9px;
                background: #eef8f3;
                color: #17795b;
                transition: border-color 160ms ease, background 160ms ease,
                    transform 160ms ease;
            }

            .attendance-viewer-import-primary:hover {
                border-color: #91c3ad;
                background: #e2f2eb;
            }

            .attendance-viewer-import-primary:active {
                transform: scale(0.98);
            }

            @media (prefers-reduced-motion: reduce) {
                .attendance-viewer-import-primary {
                    transition: none;
                }
            }

            .attendance-viewer-footer-link:hover {
                color: #17795b;
            }

            .attendance-viewer-footer-link strong {
                color: #17795b;
                font-weight: 700;
            }

            .attendance-viewer-footer-emoji {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 22px;
                height: 22px;
                font-size: 18px;
                line-height: 1;
            }

            .attendance-viewer-footer-divider {
                width: 1px;
                height: 18px;
                flex: 0 0 auto;
                background: #dfe5e2;
            }

            .attendance-today-cards {
                display: grid;
                grid-template-columns: repeat(4, minmax(0, 1fr));
                align-items: stretch;
                gap: 10px;
            }

            .attendance-today-card {
                min-width: 0;
                min-height: 76px;
                padding: 13px 14px;
                border: 1px solid #e3e9e6;
                border-radius: 13px;
                background: #f9fbfa;
            }

            .attendance-today-card span {
                display: block;
                margin-bottom: 7px;
                color: #7c8781;
                font-size: 11px;
            }

            .attendance-today-card strong {
                display: block;
                overflow: hidden;
                color: #1d2923;
                font-size: 16px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .attendance-departure-card {
                position: relative;
                min-height: 72px;
            }

            .attendance-departure-card.is-ready {
                border-color: #b8dcca;
                background: #f5fbf8;
            }

            .attendance-departure-heading {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                margin-bottom: 7px;
            }

            .attendance-departure-heading > span {
                margin: 0;
            }

            .attendance-departure-value {
                display: flex;
                align-items: center;
                gap: 7px;
                min-width: 0;
                margin-top: 7px;
            }

            .attendance-departure-value strong {
                display: block;
                min-width: 0;
                overflow: hidden;
                font-size: 18px;
                line-height: 1.2;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .attendance-departure-value em {
                flex: 0 0 auto;
                display: inline-flex;
                align-items: center;
                min-height: 20px;
                padding: 2px 7px;
                border-radius: 999px;
                background: #dff4ea;
                color: #17795b;
                font-size: 9px;
                font-style: normal;
                font-weight: 700;
                white-space: nowrap;
            }

            .attendance-departure-info {
                flex: 0 0 auto;
                width: 20px;
                height: 20px;
                padding: 0;
                border: 1px solid #cfd9d4;
                border-radius: 50%;
                background: #ffffff;
                color: #66736d;
                font-size: 11px;
                font-weight: 800;
                line-height: 18px;
                cursor: pointer;
            }

            .attendance-departure-details {
                position: absolute;
                top: calc(100% + 8px);
                right: 0;
                z-index: 20;
                display: none;
                width: 320px;
                padding: 13px;
                border: 1px solid #dce5e0;
                border-radius: 12px;
                background: #ffffff;
                box-shadow: 0 8px 22px rgba(23, 32, 28, 0.12);
            }

            .attendance-departure-card.is-expanded
            .attendance-departure-details {
                display: block;
            }

            .attendance-departure-guide strong,
            .attendance-departure-guide span {
                display: block;
            }

            .attendance-departure-guide strong {
                color: #45665a;
                font-size: 11px;
                font-weight: 700;
            }

            .attendance-departure-guide span {
                margin-top: 3px;
                color: #6f8179;
                font-size: 10px;
                line-height: 1.45;
            }

            .attendance-departure-details p b em {
                display: inline-block;
                margin-left: 5px;
                font-size: 10px;
                font-style: normal;
                font-weight: 700;
            }

            .attendance-departure-guide {
                display: block;
                margin: 0 0 10px;
                padding: 9px 10px;
                border-radius: 9px;
                background: #f4f8f6;
                color: #65716b;
                font-size: 11px;
                font-style: normal;
                line-height: 1.45;
            }

            .attendance-departure-details p {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 16px;
                margin: 8px 0 0;
                padding-top: 8px;
                border-top: 1px solid #e3e9e6;
                color: #6f7b75;
                font-size: 11px;
            }

            .attendance-departure-details p:first-child {
                margin-top: 0;
                padding-top: 0;
                border-top: 0;
            }

            .attendance-departure-details p span {
                margin: 0;
            }

            .attendance-departure-details p b {
                color: #26332d;
                font-size: 11px;
            }

            .attendance-departure-details aside {
                margin-top: 10px;
                padding: 9px 10px;
                border-radius: 9px;
                background: #eef7f3;
                color: #41685a;
                font-size: 11px;
                line-height: 1.45;
            }

            .attendance-week-list {
                display: grid;
                gap: 12px;
            }

            .attendance-week-card {
                overflow: hidden;
                border: 1px solid #dfe6e2;
                border-radius: 14px;
                background: #ffffff;
            }

            .attendance-week-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 20px;
                width: 100%;
                padding: 16px 18px;
                border: 0;
                background: #ffffff;
                color: inherit;
                font: inherit;
                text-align: left;
                cursor: pointer;
            }

            .attendance-week-header:hover {
                background: #fafcfb;
            }

            .attendance-week-heading {
                display: flex;
                align-items: center;
                gap: 11px;
                min-width: 0;
            }

            .attendance-week-chevron {
                flex: 0 0 auto;
                color: #718079;
                font-size: 25px;
                line-height: 1;
                transition: transform 150ms ease;
            }

            .attendance-week-card[data-expanded="true"]
            .attendance-week-chevron {
                transform: rotate(90deg);
            }

            .attendance-week-heading strong {
                display: block;
                color: #1b2721;
                font-size: 17px;
            }

            .attendance-week-heading div > span {
                display: block;
                margin-top: 4px;
                color: #7a8580;
                font-size: 12px;
            }

            .attendance-week-metrics {
                display: flex;
                align-items: center;
                gap: 22px;
            }

            .attendance-week-metric {
                min-width: 82px;
                text-align: right;
            }

            .attendance-week-metric span {
                display: block;
                margin-bottom: 4px;
                color: #808984;
                font-size: 11px;
            }

            .attendance-week-metric strong {
                font-size: 14px;
            }

            .attendance-day-list {
                border-top: 1px solid #e7ebe9;
            }

            .attendance-day-list[hidden] {
                display: none !important;
            }

            .attendance-day-row {
                display: grid;
                grid-template-columns:
                    105px
                    minmax(180px, 1fr)
                    115px
                    115px;
                align-items: center;
                gap: 16px;
                min-height: 68px;
                padding: 11px 18px;
                border-bottom: 1px solid #edf0ee;
                background: #ffffff;
            }

            .attendance-day-row:last-child {
                border-bottom: 0;
            }

            .attendance-day-row.is-today {
                background: #f4faf7;
                box-shadow: inset 3px 0 0 #2b8a68;
            }

            .attendance-day-row.is-vacation,
            .attendance-day-row.is-holiday {
                background: #fffbf1;
            }

            .attendance-day-row.is-today.is-vacation,
            .attendance-day-row.is-today.is-holiday {
                box-shadow: inset 3px 0 0 #c59a36;
            }

            .attendance-day-date,
            .attendance-day-time,
            .attendance-day-value {
                min-width: 0;
            }

            .attendance-day-date {
                display: flex;
                align-items: baseline;
                gap: 7px;
            }

            .attendance-day-date strong {
                color: #24302a;
                font-size: 14px;
            }

            .attendance-day-date span {
                color: #7d8782;
                font-size: 12px;
            }

            .attendance-day-time strong {
                display: block;
                overflow: hidden;
                color: #17201c;
                font-size: 15px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .attendance-day-time span {
                display: block;
                margin-top: 4px;
                overflow: hidden;
                color: #818b86;
                font-size: 11px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .attendance-day-value {
                text-align: right;
            }

            .attendance-day-value span {
                display: block;
                margin-bottom: 4px;
                color: #8a938f;
                font-size: 11px;
            }

            .attendance-day-value strong {
                color: #27332d;
                font-size: 14px;
            }

            .is-positive {
                color: #17795b !important;
            }

            .is-negative {
                color: #d84f4f !important;
            }

            .is-neutral {
                color: #626c67 !important;
            }

            .attendance-viewer-empty {
                padding: 60px 20px;
                color: #717c76;
                text-align: center;
            }

            /* Dashboard-style today summary */
            .attendance-today {
                padding: 24px;
                border-color: #dfe8e3;
                border-radius: 20px;
                box-shadow: 0 8px 24px rgba(24, 45, 36, 0.06);
            }

            .attendance-today-title {
                align-items: center;
                margin-bottom: 20px;
            }

            .attendance-today-eyebrow {
                margin-bottom: 7px;
                font-size: 12px;
            }

            .attendance-today-title strong {
                font-size: 27px;
                line-height: 1.25;
                letter-spacing: -0.035em;
            }

            .attendance-today-summary {
                display: flex;
                align-items: center;
                gap: 7px;
                margin-top: 8px !important;
                color: #68766f !important;
                font-size: 13px !important;
                line-height: 1.45;
            }

            .attendance-summary-clock {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 18px;
                height: 18px;
                color: #7b8982;
                font-size: 16px;
            }

            .attendance-today-badge {
                display: inline-flex;
                align-items: center;
                gap: 7px;
                padding: 8px 13px;
                border: 1px solid rgba(23, 121, 91, 0.12);
                font-size: 13px;
            }

            .attendance-today-badge.is-working::before {
                width: 7px;
                height: 7px;
                border-radius: 50%;
                background: currentColor;
                content: "";
            }

            .attendance-today-cards {
                gap: 14px;
            }

            .attendance-today-card {
                min-height: 104px;
                padding: 16px;
                border-color: #dfe6e2;
                border-radius: 15px;
                background: #ffffff;
                box-shadow: 0 3px 12px rgba(24, 45, 36, 0.035);
            }

            .attendance-card-heading {
                display: flex;
                align-items: center;
                gap: 9px;
                margin-bottom: 12px;
            }

            .attendance-card-heading > span {
                margin: 0;
            }

            .attendance-card-icon {
                display: inline-flex !important;
                align-items: center;
                justify-content: center;
                width: 30px;
                height: 30px;
                flex: 0 0 30px;
                border-radius: 50%;
                background: #eef7f3;
                color: #18815f !important;
                font-size: 17px !important;
                font-weight: 700;
            }

            .attendance-today-card strong {
                font-size: 19px;
                letter-spacing: -0.025em;
            }

            .attendance-departure-card {
                min-height: 104px;
                padding-top: 18px;
            }

            .attendance-departure-heading {
                margin-bottom: 13px;
            }

            .attendance-departure-heading > span::before {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 30px;
                height: 30px;
                margin-right: 9px;
                border-radius: 50%;
                background: #f2efff;
                color: #6f56c8;
                content: "◷";
                font-size: 17px;
                font-weight: 700;
                vertical-align: middle;
            }

            .attendance-departure-value {
                margin-top: 0;
            }

            .attendance-departure-value strong {
                font-size: 19px;
            }

            /* Simplified modern dashboard */
            .attendance-today {
                padding: 16px;
                border-radius: 16px;
                box-shadow: none;
            }

            .attendance-today-title {
                align-items: flex-start;
                gap: 14px;
                margin-bottom: 14px;
            }

            .attendance-today-title strong {
                font-size: 18px;
                line-height: 1.2;
                letter-spacing: -0.02em;
            }

            .attendance-today-summary {
                margin: 6px 0 0 !important;
                color: #69756f !important;
                font-size: 13px !important;
                line-height: 1.5;
            }

            .attendance-today-badge {
                padding: 6px 10px;
                font-size: 12px;
            }

            .attendance-today-badge.is-working::before,
            .attendance-card-icon,
            .attendance-departure-heading > span::before {
                display: none !important;
                content: none !important;
            }

            .attendance-today-cards {
                gap: 10px;
            }

            .attendance-today-card {
                min-height: 74px;
                padding: 13px 14px;
                border-radius: 13px;
                background: #ffffff;
                box-shadow: none;
            }

            .attendance-card-heading {
                display: block;
                margin: 0;
            }

            .attendance-today-card span {
                margin-bottom: 7px;
                font-size: 12px;
            }

            .attendance-today-card strong {
                font-size: 18px;
            }

            .attendance-departure-card {
                min-height: 74px;
                padding-top: 13px;
            }

            .attendance-departure-heading {
                margin-bottom: 7px;
            }

            .attendance-departure-details {
                width: 300px;
                padding: 12px;
                font-size: 12px;
            }

            .attendance-departure-guide strong {
                font-size: 12px;
                line-height: 1.45;
            }

            .attendance-departure-guide span,
            .attendance-departure-details p,
            .attendance-departure-details p b,
            .attendance-departure-details p b em {
                font-size: 11px;
                line-height: 1.45;
            }

            .attendance-day-date {
                align-items: center;
                flex-wrap: wrap;
            }


            @media (max-width: 900px) {
                .attendance-today-cards {
                    grid-template-columns:
                        repeat(2, minmax(0, 1fr));
                }

                .attendance-week-header {
                    align-items: flex-start;
                    flex-direction: column;
                }

                .attendance-week-metrics {
                    width: 100%;
                    justify-content: space-between;
                }

                .attendance-week-metric {
                    min-width: 0;
                    text-align: left;
                }

                .attendance-day-row {
                    grid-template-columns:
                        95px
                        minmax(150px, 1fr)
                        105px
                        105px;
                }
            }

            @media (max-width: 650px) {

                .attendance-today-cards {
                    grid-template-columns: 1fr;
                }

                .attendance-departure-details {
                    right: 0;
                    width: min(330px, calc(100vw - 64px));
                }

                #${PANEL_ID} {
                    top: 10px !important;
                    right: 10px !important;
                    width: calc(100vw - 20px) !important;
                    height: calc(100vh - 20px) !important;
                }

                .attendance-today-title {
                    flex-direction: column;
                    gap: 10px;
                }

                .attendance-day-row {
                    grid-template-columns:
                        minmax(0, 1fr)
                        auto;
                    gap: 8px 12px;
                }

                .attendance-day-date {
                    grid-column: 1;
                    grid-row: 1;
                }

                .attendance-day-time {
                    grid-column: 1;
                    grid-row: 2;
                }

                .attendance-day-value {
                    grid-column: 2;
                }

                .attendance-day-value:nth-of-type(3) {
                    grid-row: 1;
                }

                .attendance-day-value:nth-of-type(4) {
                    grid-row: 2;
                }
            }
        `;

        document.head.appendChild(style);
    }
})();
