// Material request service (in-scope: single + mass material requests, dynamic
// step-based approvers, MDM stage, template/form schema). warehouse_be-style
// service layer: business logic lives here. The DB methods (SQL-in-service) are
// appended in a later migration step; this file currently holds the pure domain
// logic folded from the former helper/* modules.
//
// Folding approvalSteps + singleRequestApproval + massRequestApproval into one
// module dissolves the lazy circular require they used to need.

const fs = require("fs");
const os = require("os");
const path = require("path");
const pool = require("../config/connection");
const DBClientWrapper = require("../helper/DBClientWrapper.js");
const {
    STEP_KINDS,
    STEP_STATUS,
    STEP_INITIAL_STATUS,
    MDM_MATERIAL_GROUP_NAME,
    ADMIN_APPROVER_USERNAME,
    MATERIAL_ADMIN_GROUP_NAME,
    SQL_NOW_EXPRESSION,
    SINGLE_REQUEST_TICKET_TYPES,
    MAX_MATERIAL_DESCRIPTION_LENGTH,
    MAX_LONG_TEXT_COLUMN_LENGTH,
    SECTION_TITLES,
    SECTION_ORDER,
    SINGLE_REQUEST_MATERIAL_CODE_SQL,
    MASS_ITEM_GROUP_CODE_LATERAL_SQL,
    MASS_ITEM_SUB_GROUP_CODE_LATERAL_SQL,
    MATERIAL_PEOPLE_SQL,
} = require("../constants/material");
const { normalizeWhitespace } = require("../utils/material");
const {
    notifyReworkApproversViaEmailPlaceholder,
} = require("../helper/reworkEmailPlaceholder");
const {
    buildSingleReworkEmailTemplate,
    buildMassReworkEmailTemplate,
} = require("../helper/reworkEmailTemplate");
// Required as a module object, not destructured: the rework flows call through
// the object so a test can swap sendReworkApproverEmail for a fake and no test
// process ever opens an SMTP socket (same seam as db.connect).
const reworkEmailSender = require("../helper/reworkEmailSender");
const materialSapStagingService = require("./materialSapStagingService");
const {
    validateMassRowsAgainstMasters,
    validateMassGridRows,
} = require("./materialMassMasterValidation");

// ===========================================================================
// Step engine (mat_*_approval_step) — shared by single + mass.
// "Current stage = lowest-level step not yet APPROVED."
// ===========================================================================

function normalizeStepStatus(value) {
    const normalized = String(value ?? "").trim().toUpperCase();
    if (normalized === "") return STEP_STATUS.WAITING;
    if (normalized === "REJECT") return STEP_STATUS.REJECTED;
    return normalized;
}

function normalizeTicketType(ticketType) {
    return String(ticketType ?? "Create").trim().toUpperCase();
}

// Build the ordered step plan from a frozen manual chain + ticket type.
// CREATE = all N manual + MDM; CHANGE = first manual + MDM; EXTEND = MDM only.
// Requester with an empty manual chain falls through to MDM-only.
function buildApprovalStepPlan({ ticketType, chain = [] } = {}) {
    const tt = normalizeTicketType(ticketType);
    const manual = (Array.isArray(chain) ? chain : [])
        .map(entry => ({
            approverUserId:
                entry?.approverUserId ?? entry?.approver_user_id ?? null,
        }))
        .filter(entry => entry.approverUserId);

    if (tt === "EXTEND" || manual.length < 1) {
        return [
            { level: 1, kind: STEP_KINDS.MDM, approverUserId: null, status: STEP_INITIAL_STATUS },
        ];
    }

    if (tt === "CHANGE") {
        return [
            { level: 1, kind: STEP_KINDS.MANUAL, approverUserId: manual[0].approverUserId, status: STEP_INITIAL_STATUS },
            { level: 2, kind: STEP_KINDS.MDM, approverUserId: null, status: STEP_INITIAL_STATUS },
        ];
    }

    // CREATE (default): full manual chain + MDM.
    const plan = manual.map((entry, index) => ({
        level: index + 1,
        kind: STEP_KINDS.MANUAL,
        approverUserId: entry.approverUserId,
        status: STEP_INITIAL_STATUS,
    }));
    plan.push({
        level: manual.length + 1,
        kind: STEP_KINDS.MDM,
        approverUserId: null,
        status: STEP_INITIAL_STATUS,
    });
    return plan;
}

function sortSteps(steps) {
    return [...(Array.isArray(steps) ? steps : [])].sort(
        (a, b) => Number(a.level) - Number(b.level)
    );
}

function stepKindOf(step) {
    return String(step?.kind ?? "").trim().toUpperCase() === STEP_KINDS.MDM
        ? STEP_KINDS.MDM
        : STEP_KINDS.MANUAL;
}

function stepApproverUserId(step) {
    return step?.approver_user_id ?? step?.approverUserId ?? null;
}

// Lowest-level step whose status is not APPROVED (NULL reads as WAITING).
function resolveActiveStep(steps) {
    for (const step of sortSteps(steps)) {
        if (normalizeStepStatus(step.status) !== STEP_STATUS.APPROVED) {
            return step;
        }
    }
    return null;
}

function stepLabelByKindLevel(kind, level) {
    return String(kind).trim().toUpperCase() === STEP_KINDS.MDM
        ? "Master Data"
        : `Approval ${level}`;
}

function stepLabel(step) {
    if (!step) return null;
    return stepLabelByKindLevel(stepKindOf(step), step.level);
}

function resolveAssignedToFromSteps(steps) {
    const active = resolveActiveStep(steps);
    if (active) return stepLabel(active);
    return Array.isArray(steps) && steps.length ? "Completed" : null;
}

function isFinalStepActive(steps) {
    const active = resolveActiveStep(steps);
    return Boolean(active) && stepKindOf(active) === STEP_KINDS.MDM;
}

function findStepByLabel(steps, label) {
    const target = String(label ?? "").trim();
    return sortSteps(steps).find(step => stepLabel(step) === target) || null;
}

// Can an actor act on a given (active) step?
//   ADMIN  => always; MANUAL => assigned approver; MDM => an MDM_MATERIAL user
//   while unclaimed (approver NULL) or the claimer.
// isAdminMaterialApprover is co-located below, so the old lazy require is gone.
function canActorActOnStep(step, actor = {}) {
    if (!step) return false;
    const { actorUserId, actorUsername, actorIsMdmMaterial } = actor;
    if (
        typeof isAdminMaterialApprover === "function" &&
        isAdminMaterialApprover(actorUsername)
    ) {
        return true;
    }
    const approverUserId = stepApproverUserId(step);
    if (stepKindOf(step) === STEP_KINDS.MDM) {
        return (
            Boolean(actorIsMdmMaterial) &&
            (approverUserId == null || String(approverUserId) === String(actorUserId))
        );
    }
    return approverUserId != null && String(approverUserId) === String(actorUserId);
}

// Public payload block for a request/item from its step rows.
function buildStepsPayload(steps) {
    const sorted = sortSteps(steps);
    const active = resolveActiveStep(sorted);
    return {
        approvalSteps: sorted.map(step => ({
            level: step.level,
            kind: stepKindOf(step),
            label: stepLabel(step),
            approverUserId: stepApproverUserId(step),
            approverName: step.approver_name ?? step.approverName ?? null,
            approverEmail: step.approver_email ?? step.approverEmail ?? null,
            status: normalizeStepStatus(step.status),
            claimedAt: step.claimed_at ?? step.claimedAt ?? null,
            actedAt: step.acted_at ?? step.actedAt ?? null,
            remark: step.remark ?? null,
        })),
        currentStageLevel: active ? active.level : null,
        currentStageLabel: active ? stepLabel(active) : null,
        currentStageKind: active ? stepKindOf(active) : null,
        isFinalStage: isFinalStepActive(sorted),
        totalStages: sorted.length,
        assignedTo: resolveAssignedToFromSteps(sorted),
    };
}

// ===========================================================================
// Single-request approval rules + patch builders.
// ===========================================================================

const normalizeUsername = value => String(value || "").trim().toUpperCase();

const normalizeSingleRequestTicketType = value => {
    const normalized = normalizeUsername(value);

    if (normalized === "CHANGE") {
        return SINGLE_REQUEST_TICKET_TYPES.CHANGE;
    }

    if (normalized === "EXTEND") {
        return SINGLE_REQUEST_TICKET_TYPES.EXTEND;
    }

    return SINGLE_REQUEST_TICKET_TYPES.CREATE;
};

// Materials administrators: the ADMIN account, plus active members of the
// MATERIAL_ADMIN group. Group membership lives in the database, but this check
// is called synchronously all over the module, so members are kept in a cache
// (normalized usernames) that refreshMaterialAdminUsernames() fills: at server
// start, every MATERIAL_ADMIN_REFRESH_MS, at each login, and when the admin
// guard sees an unknown user. Adding someone to the group therefore takes
// effect at their next login.
const MATERIAL_ADMIN_REFRESH_MS = 60 * 1000;
const MATERIAL_ADMIN_USERNAMES_QUERY = `SELECT DISTINCT u.username
    FROM ${MATERIAL_PEOPLE_SQL} u
    JOIN mst_page_access a ON a.user_group_id = u.user_group
    WHERE a.user_group_name = $1
      AND u.is_active = true`;
let materialAdminUsernames = new Set();
let materialAdminRefreshedAt = 0;

const isAdminMaterialApprover = username => {
    const normalized = normalizeUsername(username);
    return (
        normalized === ADMIN_APPROVER_USERNAME ||
        (normalized !== "" && materialAdminUsernames.has(normalized))
    );
};

/**
 * Reloads the MATERIAL_ADMIN members. Never throws: on a database error the
 * previous list stays (ADMIN keeps working regardless). `minAgeMs` skips the
 * query when the list is fresher than that, so request paths can call it
 * without hammering the database.
 */
const refreshMaterialAdminUsernames = async ({ minAgeMs = 0 } = {}) => {
    if (minAgeMs > 0 && Date.now() - materialAdminRefreshedAt < minAgeMs) {
        return materialAdminUsernames;
    }
    try {
        const { rows } = await pool.query(MATERIAL_ADMIN_USERNAMES_QUERY, [
            MATERIAL_ADMIN_GROUP_NAME,
        ]);
        materialAdminUsernames = new Set(
            rows.map(row => normalizeUsername(row.username)).filter(Boolean)
        );
        materialAdminRefreshedAt = Date.now();
    } catch (error) {
        console.error(
            "[MATERIAL-ACCESS] could not load MATERIAL_ADMIN members:",
            error && error.message
        );
    }
    return materialAdminUsernames;
};

/** Called once from server.js; tests never start it, so they never touch the DB. */
const startMaterialAdminRefresh = () => {
    refreshMaterialAdminUsernames();
    const timer = setInterval(
        () => refreshMaterialAdminUsernames(),
        MATERIAL_ADMIN_REFRESH_MS
    );
    if (typeof timer.unref === "function") {
        timer.unref();
    }
    return timer;
};

const matchesActorUserId = (assigneeUserId, actorUserId) =>
    assigneeUserId != null &&
    actorUserId != null &&
    String(assigneeUserId) === String(actorUserId);

// Separation of duties on the Master Data grab: whoever already acted as an
// approver on an earlier step of the same request must not also claim its MDM
// step, even when they are (or their group doubles as) MDM_MATERIAL.
const hasActorApprovedEarlierStep = (steps = [], activeStep, actorUserId) =>
    steps.some(
        step =>
            Number(step.level) < Number(activeStep?.level) &&
            matchesActorUserId(step.approver_user_id, actorUserId)
    );

// fieldKey names the input the client should attach the message to. It
// defaults to "reason" because every rework and reject path calls that input
// a reason; the resubmit paths pass "comment", which is what their input is
// actually called. A key naming no input on the page means the client renders
// nothing and the requester is told only that something failed.
const assertRequiredActionReason = (
    reason,
    actionLabel = "action",
    fieldKey = "reason"
) => {
    if (!String(reason || "").trim()) {
        const error = new Error(`${actionLabel} reason is required`);
        error.statusCode = 400;
        error.code = `${String(actionLabel || "action")
            .trim()
            .toUpperCase()}_REASON_REQUIRED`;
        error.errors = [
            {
                fieldKey,
                message: `${actionLabel} reason is required`,
            },
        ];
        throw error;
    }

    return String(reason).trim();
};

const buildFinalCodeValidationError = (message, code, fieldKey) => {
    const error = new Error(message);
    error.statusCode = 400;
    error.code = code;
    error.errors = [
        {
            fieldKey,
            message,
        },
    ];
    return error;
};

const normalizeCodeSegment = value => String(value || "").trim();

const buildSingleRequestFinalCode = ({
    materialGroupCode,
    materialSubGroupCode,
    finalCodeSuffix,
} = {}) => {
    const groupCode = normalizeCodeSegment(materialGroupCode);
    const subGroupCode = normalizeCodeSegment(materialSubGroupCode);
    const suffix = normalizeCodeSegment(finalCodeSuffix).toUpperCase();

    if (!/^\d{3}$/.test(groupCode)) {
        throw buildFinalCodeValidationError(
            "Material group code must be exactly 3 digits",
            "SINGLE_REQUEST_FINAL_CODE_GROUP_INVALID",
            "materialGroupCode"
        );
    }

    if (!/^\d{3}$/.test(subGroupCode)) {
        throw buildFinalCodeValidationError(
            "Sub material group code must be exactly 3 digits",
            "SINGLE_REQUEST_FINAL_CODE_SUB_GROUP_INVALID",
            "materialSubGroupCode"
        );
    }

    // Running number may be letters and/or digits (e.g. "A01"), still 3 chars.
    if (!/^[A-Z0-9]{3}$/.test(suffix)) {
        throw buildFinalCodeValidationError(
            "Final code suffix must be exactly 3 letters or digits",
            "SINGLE_REQUEST_FINAL_CODE_SUFFIX_INVALID",
            "finalCodeSuffix"
        );
    }

    return `${groupCode}.${subGroupCode}.${suffix}`;
};

// ===========================================================================
// Mass-request final codes — one running number entered per item at the
// Master Data step, typed in one by one (no batch-wide auto-increment).
//
// A mass batch stages ONE VMS_MATERIALDATA row per item, each keyed by that
// item's own request_no and carrying its own material code, so the MDM
// approver hands out N codes in one action, one per item. The composition
// itself still goes through buildSingleRequestFinalCode, so a mass code and a
// single code are the same artifact (GGG.SSS.NNN) built by the same rules.
// ===========================================================================

// Mass batches are Create-only by product decision: the grid never offers
// Change/Extend (both need an existing SAP material code, which the batch grid
// has no column for) and everything below — per-item final code generation, the
// staging push keyed on that code — assumes a freshly generated code. This is
// the server-side backstop for the UI-only restriction.
const assertMassRequestRowsAreCreateOnly = (rows = []) => {
    const offending = [];

    (Array.isArray(rows) ? rows : []).forEach((row, index) => {
        // A blank/absent field reads as Create — the grid simply omits it.
        const raw = String(row?.ticketType ?? row?.ticket_type ?? "").trim();

        if (raw === "" || raw.toUpperCase() === "CREATE") {
            return;
        }

        offending.push({
            rowIndex: index,
            fieldKey: "ticketType",
            message: `Row ${index + 1}: mass material requests only support ticket type Create (got "${raw}").`,
        });
    });

    if (offending.length > 0) {
        throw Object.assign(
            new Error(
                "Mass material requests only support ticket type Create"
            ),
            {
                statusCode: 400,
                code: "MASS_REQUEST_CREATE_ONLY",
                errors: offending,
            }
        );
    }

    return true;
};

// Each item's running number must be strictly NUMERIC, matching the fixed
// 3-char suffix segment buildSingleRequestFinalCode composes into GGG.SSS.NNN.
// Same rule as the single-request suffix (buildSingleRequestFinalCode): three
// characters, letters and/or digits, e.g. "B80". This was \d{3} — digits only —
// which rejected a valid running number that Master Data could enter without
// complaint on a single request, and said "must be exactly 3 digits" while doing
// it. The frontend has always allowed letters here, so the two disagreed.
const MASS_FINAL_CODE_SUFFIX_PATTERN = /^[A-Z0-9]{3}$/;

const buildMassFinalCodeError = (message, code, statusCode = 409) =>
    Object.assign(new Error(message), {
        statusCode,
        code,
        errors: [{ fieldKey: "finalCodeSuffix", message }],
    });

// Resolve every item's own entered running number. `finalCodeSuffixes` is a
// map keyed by item_id (string) -> suffix, one entry per item, typed in by
// Master Data one at a time — no arithmetic, no batch-wide increment. Missing
// or malformed entries fail loudly and name the offending item.
const resolveMassItemFinalCodeSuffixes = ({
    finalCodeSuffixes,
    items = [],
} = {}) => {
    const suffixByItemId =
        finalCodeSuffixes && typeof finalCodeSuffixes === "object"
            ? finalCodeSuffixes
            : {};

    return items.map((item, index) => {
        const itemNo = item?.item_no ?? index + 1;
        // Uppercased before the test and on the way out, so a lowercase entry is
        // accepted and the composed material code is stored in one casing —
        // matching what the single-request path does with its own suffix.
        const suffix = normalizeCodeSegment(
            suffixByItemId[String(item?.item_id ?? item?.id ?? "")]
        ).toUpperCase();

        if (!MASS_FINAL_CODE_SUFFIX_PATTERN.test(suffix)) {
            throw buildMassFinalCodeError(
                `Item ${itemNo}: running number is required and must be exactly 3 letters or digits.`,
                "MASS_REQUEST_FINAL_CODE_SUFFIX_INVALID",
                400
            );
        }

        return suffix;
    });
};

// Belt-and-braces. Two siblings cannot collide by construction (every item gets
// a distinct suffix), but the composed codes are what actually gets written, so
// assert the invariant instead of trusting it — a later change to the increment
// rule (per-group running numbers, say) would otherwise silently stage two
// items onto one SAP material code.
const assertMassFinalCodesAreDistinct = (plan = []) => {
    const itemNoByCode = new Map();

    for (const entry of Array.isArray(plan) ? plan : []) {
        const code = normalizeCodeSegment(entry?.final_code);

        if (!code) {
            continue;
        }

        if (itemNoByCode.has(code)) {
            throw buildMassFinalCodeError(
                `Item ${entry?.item_no}: material code ${code} is already taken by item ${itemNoByCode.get(code)} in this same batch. Use a different running number.`,
                "MASS_REQUEST_FINAL_CODE_ALREADY_EXISTS"
            );
        }

        itemNoByCode.set(code, entry?.item_no);
    }

    return true;
};

/**
 * Compose one final code per batch item from that item's own entered running
 * number.
 *
 * @param {object} opts
 * @param {Record<string, string>} opts.finalCodeSuffixes  running number per
 *                                       item, keyed by item_id, entered one by
 *                                       one at the MDM step
 * @param {Array}  opts.items            batch items, each carrying item_id /
 *                                       item_no / request_no plus the RESOLVED
 *                                       material group + sub group CODES (the
 *                                       item table stores free text — see
 *                                       MASS_ITEM_*_CODE_LATERAL_SQL). Sorted
 *                                       by item_no here for a stable order.
 * @returns {Array<{item_id, item_no, request_no, final_code}>}
 */
const buildMassRequestFinalCodePlan = ({
    finalCodeSuffixes,
    items = [],
} = {}) => {
    const orderedItems = [...(Array.isArray(items) ? items : [])].sort(
        (a, b) => Number(a?.item_no) - Number(b?.item_no)
    );
    const suffixes = resolveMassItemFinalCodeSuffixes({
        finalCodeSuffixes,
        items: orderedItems,
    });

    const plan = orderedItems.map((item, index) => {
        const itemNo = item?.item_no ?? index + 1;
        const groupCode = normalizeCodeSegment(item?.material_group_code);
        const subGroupCode = normalizeCodeSegment(
            item?.material_sub_group_code
        );

        // The item's group/sub group are free text; when neither the code nor
        // the display name matches a master row there is nothing to compose a
        // code from, and guessing would mint a wrong SAP material number.
        if (!groupCode || !subGroupCode) {
            throw buildMassFinalCodeError(
                `Item ${itemNo}: material group / sub material group could not be resolved to a master code, so no final code can be composed. Fix that item's group values and approve again.`,
                "MASS_REQUEST_FINAL_CODE_GROUP_UNRESOLVED"
            );
        }

        return {
            item_id: item?.item_id ?? item?.id ?? null,
            item_no: itemNo,
            request_no: item?.request_no ?? null,
            final_code: buildSingleRequestFinalCode({
                materialGroupCode: groupCode,
                materialSubGroupCode: subGroupCode,
                finalCodeSuffix: suffixes[index],
            }),
        };
    });

    assertMassFinalCodesAreDistinct(plan);

    return plan;
};

const canActorReviseSingleRequest = ({
    request = {},
    actorUserId,
    actorUsername,
} = {}) =>
    isAdminMaterialApprover(actorUsername) ||
    matchesActorUserId(
        request.requester_user_id ?? request.created_by,
        actorUserId
    );

const getUniqueGroupNames = rows => {
    const names = rows
        .map(row => row.user_group_name)
        .filter(Boolean)
        .map(name => String(name).trim())
        .filter(Boolean);

    return [...new Set(names)];
};

const buildLoginUserGroupInfo = (pageAccessRows = [], userGroupId = null) => {
    const groupNames = getUniqueGroupNames(pageAccessRows);

    return {
        group_name: groupNames[0] || null,
        group_names: groupNames,
        user_group: {
            id: userGroupId,
            names: groupNames,
            is_mdm_material: groupNames.includes(MDM_MATERIAL_GROUP_NAME),
            is_material_admin: groupNames.includes(MATERIAL_ADMIN_GROUP_NAME),
        },
    };
};

// --- Step-based action patch builders (single) -----------------------------
// Each returns `step` (SET fields for the step row) and optionally `header`
// (SET fields for the mat_single_request header row). stepLabel is co-located
// above, so the former lazy require is gone.

const buildStepApprovePatch = ({ remark = null } = {}) => ({
    step: {
        status: "APPROVED",
        acted_at: SQL_NOW_EXPRESSION,
        remark: remark ?? null,
    },
});

const buildStepReworkPatch = ({ activeStep, actorUserId, reason } = {}) => {
    const safeReason = assertRequiredActionReason(reason, "rework");

    return {
        step: {
            status: "REWORK",
            acted_at: SQL_NOW_EXPRESSION,
            remark: safeReason,
        },
        header: {
            status: "Rework",
            assigned_to: "Requester",
            rework_stage: stepLabel(activeStep),
            rework_by_user_id: actorUserId ?? null,
            rework_at: SQL_NOW_EXPRESSION,
            rework_reason: safeReason,
        },
    };
};

const buildReworkTargetError = (message, code, statusCode = 400) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    error.errors = [{ fieldKey: "reworkToLevel", message }];
    return error;
};

/**
 * Normalize the optional `reworkToLevel` request-body field.
 *
 * @param {number|string|null} [value] step level chosen by the client
 * @returns {number|null} the level, or null meaning "no target" — rework goes to
 *                        the requester, exactly as before this field existed
 * @throws 400 when present but not a positive integer. Junk is rejected rather
 *         than coerced, so a bad value can never read as "no target".
 */
const normalizeReworkToLevel = value => {
    if (value === undefined || value === null || value === "") {
        return null;
    }

    const level =
        typeof value === "number" || typeof value === "string"
            ? Number(value)
            : NaN;

    if (!Number.isInteger(level) || level < 1) {
        throw buildReworkTargetError(
            "Rework target level must be a step level number",
            "SINGLE_REQUEST_REWORK_TARGET_INVALID"
        );
    }

    return level;
};

/**
 * Rewind: send a request back to an earlier MANUAL step instead of back to the
 * requester. Sibling of buildStepReworkPatch, not a flag on it — headers differ.
 *
 * The header goes to Submit / "Approval N", never Rework / "Requester": Rework
 * means the requester must edit, Submit means somebody must approve, and a
 * rewound request is not the requester's to edit. rework_* still records who
 * sent it back, when, and why.
 *
 * Needs no step-engine change — the active step is the lowest level not
 * APPROVED, so reopening the target row makes it active again while the levels
 * above stay APPROVED, and approving it returns the request straight to Master
 * Data instead of replaying the chain.
 *
 * @param {object} opts
 * @param {Array}  opts.steps          locked step rows of THIS request; the
 *                                     target is resolved inside them, so a
 *                                     client-supplied level is never trusted
 * @param {object} opts.activeStep     the request's active step, which must be
 *                                     the Master Data (MDM) step
 * @param {number} opts.reworkToLevel  level of the MANUAL step to reopen
 * @param {string} [opts.actorUserId]  recorded as rework_by_user_id
 * @param {string} opts.reason         required; recorded as rework_reason
 * @returns {object} `{ step, targetStep, header, _meta }` — `step` patches the
 *                   active Master Data row, `targetStep` the reopened row
 *                   (`_meta.targetStep` carries its id for the caller), `header`
 *                   the mat_single_request row
 * @throws 403 when the active step is not Master Data; 400 when the level is not
 *         a MANUAL step of this request
 */
const buildStepRewindPatch = ({
    steps = [],
    activeStep,
    reworkToLevel,
    actorUserId,
    reason,
} = {}) => {
    const safeReason = assertRequiredActionReason(reason, "rework");
    const targetLevel = normalizeReworkToLevel(reworkToLevel);

    if (targetLevel === null) {
        throw buildReworkTargetError(
            "Rework target level is required",
            "SINGLE_REQUEST_REWORK_TARGET_INVALID"
        );
    }

    // Gated on the stage, not the actor. ADMIN passes canActorActOnStep
    // unconditionally, so this is the only place that can hold the line.
    if (stepKindOf(activeStep) !== STEP_KINDS.MDM) {
        throw buildReworkTargetError(
            "Only the Master Data stage can send a request back to an earlier approver",
            "SINGLE_REQUEST_REWORK_TARGET_FORBIDDEN",
            403
        );
    }

    const targetStep =
        sortSteps(steps).find(step => Number(step.level) === targetLevel) || null;

    if (!targetStep || stepKindOf(targetStep) !== STEP_KINDS.MANUAL) {
        throw buildReworkTargetError(
            "Rework target must be an approval step of this request",
            "SINGLE_REQUEST_REWORK_TARGET_INVALID"
        );
    }

    // No status check needed: Master Data is always the highest level and the
    // active step is the lowest non-APPROVED one, so with Master Data active
    // every MANUAL step below it is already APPROVED.
    const reopenStep = {
        status: STEP_STATUS.WAITING,
        acted_at: null,
        remark: null,
    };

    return {
        // Master Data reopens too, same shape the SAP resubmit flow uses. The
        // grab survives by omission — approver_user_id is never named here, so
        // the request comes back to the same Master Data user.
        step: reopenStep,
        targetStep: { ...reopenStep },
        header: {
            status: "Submit",
            assigned_to: stepLabel(targetStep),
            rework_stage: stepLabel(activeStep),
            rework_by_user_id: actorUserId ?? null,
            rework_at: SQL_NOW_EXPRESSION,
            rework_reason: safeReason,
        },
        // Surfaced so the caller can apply `targetStep` to the second row.
        _meta: { targetStep },
    };
};

// --- Chain replacement (Master Data rewrites the manual approver chain) -----
// Third rework mode, alongside "back to the requester" (buildStepReworkPatch)
// and "back to one earlier approver" (buildStepRewindPatch). Here Master Data
// throws the whole frozen MANUAL chain away and installs a new one, because the
// request was routed to the wrong approvers in the first place — rewinding to a
// wrong approver would just repeat the mistake.

const REWORK_NOTIFY_CHANNELS = Object.freeze({ APP: "APP", EMAIL: "EMAIL" });

const buildChainReplaceError = (
    message,
    code,
    { statusCode = 400, fieldKey = "newApprovers", errors = null } = {}
) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    error.errors = errors ?? [{ fieldKey, message }];
    return error;
};

/**
 * Normalize the optional `notifyVia` request-body field.
 *
 * @param {string|null} [value] channel chosen by the client, case-insensitive
 * @param {string} [codePrefix] SINGLE_REQUEST | MASS_REQUEST — error-code scope
 * @returns {'APP'|'EMAIL'} APP when absent/blank, so an old client that never
 *                          sends the field keeps the in-app-only behaviour
 * @throws 400 `<PREFIX>_REWORK_NOTIFY_INVALID` on anything else. Junk is
 *         rejected rather than coerced to APP: silently downgrading a requested
 *         EMAIL to APP would look like a delivery that simply never arrived.
 */
const normalizeReworkNotifyVia = (value, codePrefix = "SINGLE_REQUEST") => {
    if (value === undefined || value === null) {
        return REWORK_NOTIFY_CHANNELS.APP;
    }

    const channel =
        typeof value === "string" ? value.trim().toUpperCase() : null;

    if (channel === "") {
        return REWORK_NOTIFY_CHANNELS.APP;
    }

    if (
        channel !== REWORK_NOTIFY_CHANNELS.APP &&
        channel !== REWORK_NOTIFY_CHANNELS.EMAIL
    ) {
        throw buildChainReplaceError(
            "Rework notification channel must be APP or EMAIL",
            `${codePrefix}_REWORK_NOTIFY_INVALID`,
            { fieldKey: "notifyVia" }
        );
    }

    return channel;
};

// Images a rework mail may embed. They are the files the dialog uploaded
// through POST /material/comments/upload-image, so the limits mirror that
// endpoint's: same folder, same extensions.
const REWORK_EMAIL_ATTACHMENT_PATH_PATTERN =
    /^attachments\/comments\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(png|jpe?g|gif|webp)$/i;
const REWORK_EMAIL_MAX_ATTACHMENTS = 10;
// Whole-mail budget, not per file: most corporate mail hosts refuse a message
// somewhere between 20 and 25 MB once it is base64-encoded.
const REWORK_EMAIL_MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const REWORK_EMAIL_ATTACHMENT_NAME_MAX_LENGTH = 150;

const getReworkEmailAttachmentRoot = () =>
    path.join(path.resolve(), "backend", "public");

/**
 * Validate the images a rework mail is asked to embed.
 *
 * The client only ever sends back paths the upload endpoint handed it, but a
 * path in a request body is still input: without this check the endpoint would
 * mail any file the server can read to an address the caller picked. So the
 * path must be exactly the shape the upload endpoint produces, and must resolve
 * to an existing file inside the comment-image folder.
 *
 * @param {Array<{name?: string, fileName?: string, path?: string, filePath?: string}>|null} value
 * @param {string} [codePrefix] SINGLE_REQUEST | MASS_REQUEST — error-code scope
 * @param {object} [deps] test seam
 * @param {string} [deps.attachmentRoot] directory the relative paths resolve in
 * @returns {Array<{name: string, path: string, absolutePath: string}>}
 * @throws 400 `<PREFIX>_REWORK_EMAIL_ATTACHMENT_INVALID`
 */
const normalizeReworkEmailAttachments = (
    value,
    codePrefix = "SINGLE_REQUEST",
    deps = {}
) => {
    if (value === undefined || value === null) {
        return [];
    }

    const fail = message => {
        throw buildChainReplaceError(
            message,
            `${codePrefix}_REWORK_EMAIL_ATTACHMENT_INVALID`,
            { fieldKey: "emailAttachments" }
        );
    };

    if (!Array.isArray(value)) {
        fail("Email attachments must be a list of uploaded images");
    }

    if (value.length > REWORK_EMAIL_MAX_ATTACHMENTS) {
        fail(
            `A rework email can carry at most ${REWORK_EMAIL_MAX_ATTACHMENTS} images`
        );
    }

    const attachmentRoot = deps.attachmentRoot ?? getReworkEmailAttachmentRoot();
    const rootPrefix = `${path.resolve(attachmentRoot)}${path.sep}`;
    const seenPaths = new Set();
    const attachments = [];
    let totalBytes = 0;

    for (const item of value) {
        const rawPath =
            item && typeof item === "object" ? item.path ?? item.filePath : null;
        const relativePath =
            typeof rawPath === "string" ? rawPath.trim().replace(/^\/+/, "") : "";

        if (!REWORK_EMAIL_ATTACHMENT_PATH_PATTERN.test(relativePath)) {
            fail("Email attachment is not an uploaded comment image");
        }

        if (seenPaths.has(relativePath)) {
            continue;
        }

        const absolutePath = path.resolve(attachmentRoot, relativePath);
        let stats = null;

        if (absolutePath.startsWith(rootPrefix)) {
            try {
                stats = fs.statSync(absolutePath);
            } catch (error) {
                stats = null;
            }
        }

        if (!stats || !stats.isFile()) {
            fail("Email attachment was not found. Please upload the image again");
        }

        totalBytes += stats.size;

        if (totalBytes > REWORK_EMAIL_MAX_ATTACHMENT_BYTES) {
            fail(
                `Email attachments are limited to ${Math.round(
                    REWORK_EMAIL_MAX_ATTACHMENT_BYTES / (1024 * 1024)
                )} MB in total`
            );
        }

        const rawName =
            typeof item.name === "string"
                ? item.name
                : typeof item.fileName === "string"
                  ? item.fileName
                  : "";
        // A display name only: it becomes the attachment's filename header, so
        // control characters and path separators have no business in it.
        const name =
            rawName
                .replace(/[\u0000-\u001f\u007f\\/]/g, " ")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, REWORK_EMAIL_ATTACHMENT_NAME_MAX_LENGTH) ||
            path.basename(relativePath);

        seenPaths.add(relativePath);
        attachments.push({ name, path: relativePath, absolutePath });
    }

    return attachments;
};

/**
 * Normalize + require the mail content that goes with `notifyVia: 'EMAIL'`.
 *
 * Both fields are optional on the wire (an APP rework carries neither) but
 * mandatory once EMAIL is chosen: Master Data edits a generated draft in the
 * dialog, so a blank subject or body means the draft never loaded or the editor
 * was cleared. Sending an empty mail to an approver is worse than refusing —
 * he would get a blank message and no way to know what to review.
 *
 * @param {'APP'|'EMAIL'} notifyVia normalized channel
 * @param {object} [body] the request body's `emailSubject` / `emailBody`, plus
 *                        the optional `emailAttachments` (uploaded images the
 *                        mail embeds; see normalizeReworkEmailAttachments)
 * @param {string} [codePrefix] SINGLE_REQUEST | MASS_REQUEST — error-code scope
 * @param {object} [deps] test seam, passed to normalizeReworkEmailAttachments
 * @returns {{emailSubject: string, emailBody: string, emailAttachments: Array}|null}
 *          null on the APP channel, where there is nothing to send
 * @throws 400 `<PREFIX>_REWORK_EMAIL_CONTENT_REQUIRED` when either is blank
 * @throws 400 `<PREFIX>_REWORK_EMAIL_ATTACHMENT_INVALID` on a bad attachment
 */
const assertReworkEmailContent = (
    notifyVia,
    { emailSubject = null, emailBody = null, emailAttachments = null } = {},
    codePrefix = "SINGLE_REQUEST",
    deps = {}
) => {
    if (notifyVia !== REWORK_NOTIFY_CHANNELS.EMAIL) {
        return null;
    }

    const subject = typeof emailSubject === "string" ? emailSubject.trim() : "";
    const body = typeof emailBody === "string" ? emailBody.trim() : "";
    const errors = [];

    if (subject === "") {
        errors.push({
            fieldKey: "emailSubject",
            message: "Email subject is required to notify by email",
        });
    }

    if (body === "") {
        errors.push({
            fieldKey: "emailBody",
            message: "Email body is required to notify by email",
        });
    }

    if (errors.length > 0) {
        throw buildChainReplaceError(
            "Email subject and body are required to notify by email",
            `${codePrefix}_REWORK_EMAIL_CONTENT_REQUIRED`,
            { errors }
        );
    }

    // The body keeps the editor's own leading/trailing layout; only the subject
    // is trimmed, because a subject is a single line by definition.
    return {
        emailSubject: subject,
        emailBody: String(emailBody),
        emailAttachments: normalizeReworkEmailAttachments(
            emailAttachments,
            codePrefix,
            deps
        ),
    };
};

/**
 * Does this body ask for chain replacement at all?
 *
 * Absent, null and `[]` all read as "no" so the plain rework-to-requester and
 * rewind paths stay byte-for-byte what they were; anything else (including a
 * non-array) reads as "yes" and is then rejected loudly by the plan builder,
 * never silently ignored.
 *
 * @param {*} newApprovers raw request-body value
 * @returns {boolean}
 */
const isChainReplaceRequested = newApprovers =>
    newApprovers !== undefined &&
    newApprovers !== null &&
    !(Array.isArray(newApprovers) && newApprovers.length === 0);

const normalizeNewApproverIds = (newApprovers, codePrefix) => {
    if (!Array.isArray(newApprovers) || newApprovers.length === 0) {
        throw buildChainReplaceError(
            "New approvers must be a non-empty ordered list of user ids",
            `${codePrefix}_REWORK_APPROVER_INVALID`
        );
    }

    const ids = newApprovers.map(value =>
        value === undefined || value === null ? "" : String(value).trim()
    );

    if (ids.some(id => id === "")) {
        throw buildChainReplaceError(
            "New approvers must all be user ids",
            `${codePrefix}_REWORK_APPROVER_INVALID`
        );
    }

    return ids;
};

/**
 * Chain replacement: Master Data replaces this request's whole MANUAL chain
 * with `newApprovers` (ordered, index 0 = Approval 1) and re-queues itself
 * behind them. Sibling of buildStepRewindPatch — pure logic only, so the SQL
 * stays in the service methods and this stays unit-testable.
 *
 * Why Master Data only: it is the one stage that sees every request and can
 * tell that the routing itself was wrong. A MANUAL approver rewriting the chain
 * could approve-by-substitution — swap the approvers above him for nobody, or
 * for himself. Gated on the stage, not the actor, because ADMIN passes
 * canActorActOnStep unconditionally and this is the only place that can hold
 * the line.
 *
 * Why the MDM row is patched, not recreated: its approver_user_id/claimed_at
 * carry the grab. Deleting and re-inserting it would silently return the
 * request to the open MDM pool, so the row is moved to level N+1 and reopened
 * while both grab columns go unnamed (untouched by omission).
 *
 * Levels are contiguous 1..N+1 and (request_id, level) is UNIQUE, so the caller
 * must apply the plan in this order: DELETE the MANUAL rows, THEN move the MDM
 * row to `mdmStep.level`, THEN insert `manualSteps`. Any other order can collide
 * with the MDM row's old level (e.g. 2 approvers replacing 2 approvers).
 *
 * @param {object} opts
 * @param {Array}  [opts.steps]        locked step rows of THIS request (unused
 *                                     for routing — the plan is derived from the
 *                                     new list — kept for signature symmetry
 *                                     with the sibling builders)
 * @param {object} opts.activeStep     the request's active step, which must be
 *                                     the Master Data (MDM) step; it is also the
 *                                     row that gets moved to level N+1
 * @param {Array}  opts.newApprovers   ordered mst_user user_ids, index 0 = Approval 1
 * @param {number|string|null} [opts.reworkToLevel] rewind target, if the body
 *                                     also carried one — mutually exclusive
 * @param {string} [opts.requesterUserId] request owner; may not approve his own request
 * @param {string} [opts.actorUserId]  recorded as rework_by_user_id
 * @param {string} opts.reason         required; recorded as rework_reason
 * @param {string} [opts.codePrefix]   SINGLE_REQUEST | MASS_REQUEST
 * @returns {object} `{ approverIds, manualSteps, mdmStep, header, _meta }` —
 *                   `manualSteps` are INSERT specs (insertSingleRequestApprovalSteps /
 *                   insertMassItemApprovalSteps shape), `mdmStep` is the SET
 *                   patch for the existing MDM row, `header` the request/item
 *                   header patch, `_meta.mdmStep` the MDM row itself
 * @throws 400 `<PREFIX>_REWORK_TARGET_CONFLICT` when a rewind target came too;
 *         403 `<PREFIX>_REWORK_TARGET_FORBIDDEN` when the active step is not
 *         Master Data; 400 `<PREFIX>_REWORK_APPROVER_INVALID` when the list is
 *         empty, blank, duplicated, contains the requester, or contains the
 *         Master Data claimer. Existence/active-ness of the ids needs the DB and
 *         is asserted by the caller (assertActiveApproverUsersExist).
 */
const buildStepChainReplacePlan = ({
    steps = [],
    activeStep,
    newApprovers,
    reworkToLevel = null,
    requesterUserId = null,
    actorUserId = null,
    reason,
    codePrefix = "SINGLE_REQUEST",
} = {}) => {
    void steps;
    const safeReason = assertRequiredActionReason(reason, "rework");

    // Mode conflict first: a body carrying both targets is ambiguous about what
    // the approver meant, and guessing either way rewrites the chain wrongly.
    const hasRewindTarget =
        reworkToLevel !== undefined &&
        reworkToLevel !== null &&
        reworkToLevel !== "";

    if (
        Array.isArray(newApprovers) &&
        newApprovers.length > 0 &&
        hasRewindTarget
    ) {
        throw buildChainReplaceError(
            "Choose either a rework target level or a new approver chain, not both",
            `${codePrefix}_REWORK_TARGET_CONFLICT`,
            { fieldKey: "reworkToLevel" }
        );
    }

    // Stage gate before field validation: a non-Master-Data approver must get
    // the same 403 whether or not his payload happens to be well formed.
    if (stepKindOf(activeStep) !== STEP_KINDS.MDM) {
        throw buildChainReplaceError(
            "Only the Master Data stage can replace the approver chain",
            `${codePrefix}_REWORK_TARGET_FORBIDDEN`,
            { statusCode: 403 }
        );
    }

    const ids = normalizeNewApproverIds(newApprovers, codePrefix);

    // A repeated id would make the same person approve twice, which the step
    // engine reads as two independent stages nobody can distinguish.
    if (new Set(ids).size !== ids.length) {
        throw buildChainReplaceError(
            "New approvers must be distinct",
            `${codePrefix}_REWORK_APPROVER_INVALID`
        );
    }

    if (
        requesterUserId != null &&
        ids.some(id => String(id) === String(requesterUserId))
    ) {
        throw buildChainReplaceError(
            "The requester cannot approve their own request",
            `${codePrefix}_REWORK_APPROVER_INVALID`
        );
    }

    // Separation of duties on the grab: whoever holds Master Data must not also
    // sit in the manual chain he just wrote — he would approve into himself.
    const mdmApproverUserId = stepApproverUserId(activeStep);

    if (
        mdmApproverUserId != null &&
        ids.some(id => String(id) === String(mdmApproverUserId))
    ) {
        throw buildChainReplaceError(
            "The Master Data approver cannot be part of the new approver chain",
            `${codePrefix}_REWORK_APPROVER_INVALID`
        );
    }

    const mdmLevel = ids.length + 1;

    return {
        approverIds: ids,
        // INSERT specs, not patches: these rows do not exist yet.
        manualSteps: ids.map((approverUserId, index) => ({
            level: index + 1,
            kind: STEP_KINDS.MANUAL,
            approverUserId,
            status: STEP_INITIAL_STATUS,
        })),
        // SET patch for the surviving MDM row. approver_user_id and claimed_at
        // are absent on purpose — the grab survives by omission.
        mdmStep: {
            level: mdmLevel,
            status: STEP_STATUS.WAITING,
            acted_at: null,
            remark: null,
        },
        header: {
            // Submit, never Rework: the request is not the requester's to edit,
            // it is waiting on the brand-new Approval 1.
            status: "Submit",
            assigned_to: stepLabelByKindLevel(STEP_KINDS.MANUAL, 1),
            rework_stage: stepLabel(activeStep),
            rework_by_user_id: actorUserId ?? null,
            rework_at: SQL_NOW_EXPRESSION,
            rework_reason: safeReason,
        },
        _meta: { mdmStep: activeStep, mdmLevel, reason: safeReason },
    };
};

/**
 * Build the `notify` block a rework response carries.
 *
 * MUST be called after the transaction commits: the EMAIL branch is a real (if
 * currently inert) side effect, and a side effect fired inside the transaction
 * would survive a rollback that undid the chain it announced.
 *
 * `sent` is always false today — the EMAIL template is not written yet — and
 * `placeholder` tells the client which of the two false-s it is looking at:
 * true "we owe you a mail", false "APP needs no mail at all".
 *
 * @param {'APP'|'EMAIL'} notifyVia normalized channel
 * @param {object} [ctx] context handed to the placeholder sender
 * @returns {{via: string, sent: boolean, placeholder: boolean}}
 */
const buildReworkNotifyResult = (notifyVia, ctx = {}) => {
    if (notifyVia !== REWORK_NOTIFY_CHANNELS.EMAIL) {
        return {
            via: REWORK_NOTIFY_CHANNELS.APP,
            sent: false,
            placeholder: false,
        };
    }

    return {
        via: REWORK_NOTIFY_CHANNELS.EMAIL,
        ...notifyReworkApproversViaEmailPlaceholder(ctx),
    };
};

/**
 * Who is copied on a rework mail: every active Master Data (MDM_MATERIAL) user,
 * plus the fixed addresses in REWORK_EMAIL_CC (comma separated).
 *
 * Never rejects — it runs after COMMIT, next to the send it feeds. A lookup
 * that fails costs the mail its CC line, not the mail: the approver still gets
 * it, and the thread row still records who was (not) copied.
 *
 * @param {object} client pg client, used after COMMIT
 * @returns {Promise<string[]>} candidate addresses; the sender dedupes them and
 *          drops the To address
 */
const resolveReworkEmailCcRecipients = async client => {
    const emails = [];

    try {
        const mdmUsers = await queryActiveMdmMaterialUsers(client);
        emails.push(...mdmUsers.map(user => user.email));
    } catch (error) {
        console.error(
            "[rework-email] could not resolve the Master Data CC list:",
            error
        );
    }

    emails.push(...String(process.env.REWORK_EMAIL_CC ?? "").split(/[,;]/));

    return emails
        .map(email => String(email ?? "").trim())
        .filter(email => email !== "");
};

/**
 * Extra `To` recipient(s) for a rework mail: the requester who created the
 * request, so both the picked approver and the requester receive the mail on
 * the `To` line.
 *
 * Never rejects — it runs after COMMIT, next to resolveReworkEmailCcRecipients.
 * If the requester account is inactive, missing, or has no email on file, it
 * resolves to `[]` so the mail still goes out to the picked approver.
 *
 * @param {object} client pg client, used after COMMIT
 * @param {string|number|null} [requesterUserId] created_by / requester_user_id
 * @returns {Promise<string[]>}
 */
const resolveReworkEmailRequesterRecipients = async (
    client,
    requesterUserId
) => {
    const id = String(requesterUserId ?? "").trim();
    if (id === "") {
        return [];
    }

    try {
        const result = await client.query(
            `SELECT mu.user_id, mu.email, mu.is_active
               FROM ${MATERIAL_PEOPLE_SQL} mu
              WHERE mu.user_id = ANY($1::text[])`,
            [[id]]
        );

        return (result?.rows ?? [])
            .filter(row => row && row.is_active !== false)
            .map(row => String(row.email ?? "").trim())
            .filter(email => email !== "");
    } catch (error) {
        console.error(
            "[rework-email] could not resolve the requester To address:",
            error
        );
        return [];
    }
};

/**
 * The `notify` block the EMAIL rework channel carries — the live send.
 *
 * Same post-commit rule as buildReworkNotifyResult, and the same reason: this
 * one really does put a mail on the wire, so it must not be able to run inside
 * a transaction that can still roll back.
 *
 * Only reached when the dialog picked somebody, because the mail is addressed to
 * that person (index 0 of the list). A rework with no picked recipient has
 * nobody to write to and keeps the inert buildReworkNotifyResult.
 *
 * Since the 2026-08-07 product decision this is the WHOLE of the EMAIL path:
 * the pick is a recipient, not an approver, so the request is not reassigned and
 * `approverUserId` names the addressee only (see requestSingleRequestRework).
 *
 * Never rejects: sendReworkApproverEmail turns every failure into
 * `{sent:false, error}` so a dead SMTP server cannot make a committed rework
 * look like it failed.
 *
 * @param {object} client pg client, used after COMMIT
 * @param {object} opts
 * @param {{emailSubject: string, emailBody: string, emailAttachments?: Array}} opts.mailContent validated content
 * @param {'SINGLE'|'MASS'} opts.requestKind mat_rework_email.request_kind
 * @param {number} opts.requestId    mat_single_request.id / mat_mass_request.id
 * @param {string} opts.requestNo    request_no the [MMS#...] thread token names
 * @param {string} opts.approverUserId the picked new Approval 1
 * @param {string|null} opts.approverEmail his mst_user.email, already resolved
 *                                         by assertActiveApproverUsersExist
 * @param {string|null} [opts.requesterUserId] the request's creator, added to To
 * @param {string} [opts.actorUserId] the Master Data actor
 * @returns {Promise<{via:'EMAIL', sent:boolean, error?:string}>}
 */
const sendReworkChainReplaceEmail = async (
    client,
    {
        mailContent,
        requestKind,
        requestId,
        requestNo,
        approverUserId,
        approverEmail,
        requesterUserId = null,
        actorUserId = null,
    } = {}
) =>
    await reworkEmailSender.sendReworkApproverEmail(client, {
        requestKind,
        requestId,
        requestNo,
        subject: mailContent.emailSubject,
        body: mailContent.emailBody,
        toEmail: approverEmail,
        additionalToEmails: await resolveReworkEmailRequesterRecipients(
            client,
            requesterUserId
        ),
        toUserId: approverUserId,
        sentByUserId: actorUserId,
        ccEmails: await resolveReworkEmailCcRecipients(client),
        attachments: mailContent.emailAttachments ?? [],
    });

const buildStepRejectPatch = ({ activeStep, reason } = {}) => {
    const safeReason = assertRequiredActionReason(reason, "reject");

    return {
        step: {
            status: "REJECTED",
            acted_at: SQL_NOW_EXPRESSION,
            remark: safeReason,
        },
        header: {
            status: "CANCEL",
            assigned_to: "Cancelled",
        },
        // Surfaced for callers that want to record the rejecting actor on the
        // step row without re-deriving it here.
        _meta: { rejectStep: activeStep || null },
    };
};

// ===========================================================================
// Mass-request approval (mat_mass_request_item / *_approval_step).
// ===========================================================================

/**
 * Update approval_1/2/3_user_id on a single in-flight mass-request item when the
 * administrator retargets the approver master. Unlike the single-request path
 * this does NOT touch status or assigned_to — the mass approve flow manages its
 * own stage progression. Takes a passed-in pg client (DB helper).
 */
const syncMassRequestItemApprovalSnapshot = async (
    client,
    itemId,
    patch = {}
) => {
    const setClauses = [];
    const params = [itemId];
    let paramIdx = 2;

    if (Object.prototype.hasOwnProperty.call(patch, "approval_1_user_id")) {
        setClauses.push(`approval_1_user_id = $${paramIdx}`);
        params.push(patch.approval_1_user_id ?? null);
        paramIdx++;
    }

    if (Object.prototype.hasOwnProperty.call(patch, "approval_2_user_id")) {
        setClauses.push(`approval_2_user_id = $${paramIdx}`);
        params.push(patch.approval_2_user_id ?? null);
        paramIdx++;
    }

    if (Object.prototype.hasOwnProperty.call(patch, "approval_3_user_id")) {
        setClauses.push(`approval_3_user_id = $${paramIdx}`);
        params.push(patch.approval_3_user_id ?? null);
        paramIdx++;
    }

    if (setClauses.length === 0) {
        return;
    }

    setClauses.push("updated_at = NOW()");

    await client.query(
        `UPDATE mat_mass_request_item
         SET ${setClauses.join(", ")}
         WHERE id = $1`,
        params
    );
};

// Mass requests are always CREATE; every item starts on the same step plan. The
// `step` block is applied to the active step row of each item the action moves
// (its cohort, see resolveMassActionCohort); the `header` block to those items'
// mat_mass_request_item rows by the caller.

const buildMassStepApprovePatch = ({ remark } = {}) => ({
    step: {
        status: STEP_STATUS.APPROVED,
        acted_at: SQL_NOW_EXPRESSION,
        remark: remark ?? null,
    },
});

const buildMassStepReworkPatch = ({ activeStep, actorUserId, reason } = {}) => {
    const safeReason = assertRequiredActionReason(reason, "rework");

    return {
        step: {
            status: STEP_STATUS.REWORK,
            acted_at: SQL_NOW_EXPRESSION,
            remark: safeReason,
        },
        header: {
            status: "Rework",
            assigned_to: "Requester",
            rework_stage: stepLabel(activeStep),
            rework_by_user_id: actorUserId ?? null,
            rework_at: SQL_NOW_EXPRESSION,
            rework_reason: safeReason,
        },
    };
};

const buildMassStepRejectPatch = ({ reason } = {}) => {
    const safeReason = assertRequiredActionReason(reason, "reject");

    return {
        step: {
            status: STEP_STATUS.REJECTED,
            acted_at: SQL_NOW_EXPRESSION,
            remark: safeReason,
        },
        header: {
            status: "CANCEL",
            assigned_to: "Cancelled",
        },
    };
};

// ===========================================================================
// Request comment history (mat_request_comment).
// ===========================================================================
// Append-only record of everything said about a request: the requester's submit
// reason, every approve remark, every rework reason, the reject reason. Written
// ALONGSIDE the step/header transitions above, never instead of them — nothing
// reads this table to decide what happens next, so a request's routing behaves
// identically whether the table is there or not.
//
// It exists because the routing columns cannot hold a history: a stage reworked
// twice overwrites its own remark and its own rework_reason, and the reason that
// gets overwritten is one somebody typed.

const REQUEST_COMMENT_KINDS = Object.freeze({
    SINGLE: "SINGLE",
    MASS: "MASS",
});

// CORRESPONDENCE is the email-only rework channel: a message went out, the
// request did not move. It exists because a reviewer can change attachments on
// that channel and a removal still needs an audit line — REWORK would tell
// every later reader the request was reworked when nothing was.
const REQUEST_COMMENT_EVENTS = Object.freeze({
    SUBMIT: "SUBMIT",
    RESUBMIT: "RESUBMIT",
    APPROVE: "APPROVE",
    REWORK: "REWORK",
    REJECT: "REJECT",
    CORRESPONDENCE: "CORRESPONDENCE",
});

// A comment with nothing in it is stored as NULL, never "": a Create request has
// no submit reason to give and an approve remark is optional, so "nothing was
// said" has one representation instead of two that render differently.
const buildRequestCommentRow = ({
    requestKind,
    requestId,
    eventType,
    stage = null,
    actorUserId = null,
    comment = null,
} = {}) => ({
    request_kind: requestKind,
    request_id: Number(requestId),
    event_type: eventType,
    stage: stage ?? null,
    actor_user_id: actorUserId ?? null,
    comment: String(comment ?? "").trim() || null,
});

// 20260812_mat_request_comment.sql is applied by hand. Until it lands, the
// action still has to go through — recording what was said is not worth failing
// the approval that said it.
const isMissingRequestCommentTableError = error =>
    error?.code === "42P01" &&
    /mat_request_comment/i.test(String(error?.message || ""));

// Runs inside a SAVEPOINT because a failed statement poisons the whole
// transaction: without one, catching the missing-table error here would still
// leave every following statement — COMMIT included — failing with 25P02. Any
// other error is rethrown, so a real write problem still fails the action.
const insertRequestComment = async (client, commentRow = {}) => {
    const row = buildRequestCommentRow(commentRow);

    await client.query("SAVEPOINT mat_request_comment_insert");

    try {
        await client.query(
            `INSERT INTO mat_request_comment (
                request_kind,
                request_id,
                event_type,
                stage,
                actor_user_id,
                comment,
                created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
            [
                row.request_kind,
                row.request_id,
                row.event_type,
                row.stage,
                row.actor_user_id,
                row.comment,
            ]
        );
        await client.query("RELEASE SAVEPOINT mat_request_comment_insert");
    } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT mat_request_comment_insert");

        if (!isMissingRequestCommentTableError(error)) {
            throw error;
        }

        console.warn(
            `mat_request_comment is missing; skipping ${row.event_type} comment for ${row.request_kind} request ${row.request_id}`
        );
    }
};

// ===========================================================================
// User preference store: one row per (user, key). Generic over the key so a
// second preference (a different page, a different setting) is a new row, not
// a migration.
// ===========================================================================

// 20260814_mst_user_preference.sql is applied by hand, same as the comment
// table. Until it lands, a read degrading to "nothing stored" is exactly the
// first-visit case the caller already has to handle, so there is no separate
// fallback to write.
const isMissingUserPreferenceTableError = error =>
    error?.code === "42P01" &&
    /mst_user_preference/i.test(String(error?.message || ""));

const getUserPreference = async ({ userId, key }) => {
    try {
        return await DBClientWrapper(async client => {
            const result = await client.query(
                `SELECT pref_value
                 FROM mst_user_preference
                 WHERE user_id = $1
                   AND pref_key = $2`,
                [userId, key]
            );
            return result.rows[0]?.pref_value ?? null;
        });
    } catch (error) {
        if (isMissingUserPreferenceTableError(error)) {
            return null;
        }

        console.error("Error fetching user preference:", error);
        throw error;
    }
};

// One row per (user, key) by construction: ON CONFLICT overwrites in place
// rather than a read-modify-write, so two tabs saving at once never race into
// two rows.
const setUserPreference = async ({ userId, key, value }) => {
    await DBClientWrapper(async client => {
        await client.query(
            `INSERT INTO mst_user_preference (user_id, pref_key, pref_value, updated_at)
             VALUES ($1, $2, $3, NOW())
             ON CONFLICT (user_id, pref_key)
             DO UPDATE SET pref_value = EXCLUDED.pref_value, updated_at = EXCLUDED.updated_at`,
            [userId, key, value]
        );
    });
};

// ===========================================================================
// Material template: description / long-text + value validation.
// ===========================================================================

const normalizeTemplateValue = value =>
    normalizeWhitespace(value).toUpperCase();

const hasValue = value =>
    value !== undefined &&
    value !== null &&
    !(typeof value === "string" && normalizeWhitespace(value) === "");

// Partition a full description into the four SAP columns (material description,
// 40 chars = SAP MAKTX cap, + 3 long-text continuation columns of 70 each →
// 250 total) by fixed position. This is a plain positional slice — NOT
// word-aware — so concatenating the columns back reproduces the source exactly.
// The UI's splitMaterialDescription (ui_vms/src/helper/materialDescription.js)
// uses the same positional partition; it differs only in that this create path
// collapses internal whitespace runs up-front (normalizeWhitespace) while an
// approver edit is preserved verbatim.
const MAX_COMBINED_DESCRIPTION_LENGTH =
    MAX_MATERIAL_DESCRIPTION_LENGTH + MAX_LONG_TEXT_COLUMN_LENGTH * 3; // 250
const partitionIntoColumns = text => {
    const capped = normalizeWhitespace(text).slice(
        0,
        MAX_COMBINED_DESCRIPTION_LENGTH
    );
    return {
        material_description: capped.slice(0, MAX_MATERIAL_DESCRIPTION_LENGTH),
        long_text_1: capped.slice(
            MAX_MATERIAL_DESCRIPTION_LENGTH,
            MAX_MATERIAL_DESCRIPTION_LENGTH + MAX_LONG_TEXT_COLUMN_LENGTH
        ),
        long_text_2: capped.slice(
            MAX_MATERIAL_DESCRIPTION_LENGTH + MAX_LONG_TEXT_COLUMN_LENGTH,
            MAX_MATERIAL_DESCRIPTION_LENGTH + MAX_LONG_TEXT_COLUMN_LENGTH * 2
        ),
        long_text_3: capped.slice(
            MAX_MATERIAL_DESCRIPTION_LENGTH + MAX_LONG_TEXT_COLUMN_LENGTH * 2,
            MAX_MATERIAL_DESCRIPTION_LENGTH + MAX_LONG_TEXT_COLUMN_LENGTH * 3
        ),
    };
};

const buildMaterialDescriptionAndLongText = (templateValues = {}, templateConfig = {}) => {
    const fields = Array.isArray(templateConfig?.fields) ? templateConfig.fields : [];
    const sortedFields = [...fields].sort((a, b) => {
        const orderA = Number(a.fieldOrder ?? Number.MAX_SAFE_INTEGER);
        const orderB = Number(b.fieldOrder ?? Number.MAX_SAFE_INTEGER);
        return orderA - orderB;
    });

    const descriptionParts = [];
    for (const field of sortedFields) {
        const value = normalizeTemplateValue(templateValues[field.fieldKey]);
        if (value) {
            descriptionParts.push(value);
        }
    }

    const fullDescription = normalizeWhitespace(descriptionParts.join(" "));
    return partitionIntoColumns(fullDescription);
};

const TEMPLATE_VALIDATORS = {
    PREFIX: (value, rule) => {
        if (!hasValue(value)) return { valid: true, normalizedValue: "" };

        const prefixes = normalizeTemplateValue(rule.prefix_value || "")
            .split("|")
            .map(item => item.trim())
            .filter(Boolean);
        const normalizedValue = normalizeTemplateValue(value);
        if (prefixes.length === 0) return { valid: true, normalizedValue };

        const matchedPrefix = prefixes.find(prefix =>
            normalizedValue.startsWith(prefix)
        );

        if (matchedPrefix) {
            return { valid: true, normalizedValue };
        }

        return {
            valid: false,
            normalizedValue,
        };
    },
    // Special characters are allowed in every spec input; the CAPITAL_* rules
    // only reject lowercase letters (normalizeTemplateValue uppercases anyway)
    // and NUMERIC_ONLY only rejects letters.
    CAPITAL_ONLY: value => {
        if (!hasValue(value)) return { valid: true, normalizedValue: "" };
        const normalizedValue = normalizeTemplateValue(value);
        return {
            valid: /^[^a-z]+$/.test(normalizedValue),
            normalizedValue,
        };
    },
    CAPITAL_NO_SPECIAL_CHARS: value => {
        if (!hasValue(value)) return { valid: true, normalizedValue: "" };
        const normalizedValue = normalizeTemplateValue(value);
        return {
            valid: /^[^a-z]+$/.test(normalizedValue),
            normalizedValue,
        };
    },
    ALPHANUMERIC_CAPITAL: value => {
        if (!hasValue(value)) return { valid: true, normalizedValue: "" };
        const normalizedValue = normalizeTemplateValue(value);
        return {
            valid: /^[^a-z]+$/.test(normalizedValue),
            normalizedValue,
        };
    },
    MIXED_ALPHA_NUM_UNIT: value => {
        if (!hasValue(value)) return { valid: true, normalizedValue: "" };
        const normalizedValue = normalizeTemplateValue(value);
        return {
            valid: true,
            normalizedValue,
        };
    },
    NUMERIC_ONLY: value => {
        if (!hasValue(value)) return { valid: true, normalizedValue: "" };
        const normalizedValue = normalizeTemplateValue(value).replace(
            /,/g,
            "."
        );
        return {
            valid: /^[^A-Za-z]+$/.test(normalizedValue),
            normalizedValue,
        };
    },
    NONE: value => ({
        valid: true,
        normalizedValue: hasValue(value) ? normalizeTemplateValue(value) : "",
    }),
};

const mapTemplateConfigRows = rows => {
    if (!rows.length) return null;

    const firstRow = rows[0];
    const fieldRules = rows.map(row => ({
        templateRuleId: row.template_rule_id,
        fieldId: row.field_id,
        fieldCode: row.field_code,
        fieldKey: row.field_key,
        fieldNameId: row.field_name_id,
        dataType: row.data_type,
        fieldOrder: row.field_order,
        isMandatory: row.is_mandatory,
        validationRuleType: row.validation_rule_type,
        prefixValue: row.prefix_value,
        ruleDetail: row.rule_detail,
        maxLength: row.max_length,
    }));

    return {
        templateId: firstRow.template_id,
        templateCode: firstRow.template_code,
        templateName: firstRow.template_name,
        materialGroupCode: firstRow.material_group_code,
        fields: fieldRules,
    };
};

const validateTemplateValues = (templateConfig, rawValues = {}) => {
    const errors = [];
    const normalizedValues = {};
    const descriptionParts = [];

    for (const fieldRule of templateConfig.fields) {
        const rawValue = rawValues[fieldRule.fieldKey];
        const validator =
            TEMPLATE_VALIDATORS[fieldRule.validationRuleType] ||
            TEMPLATE_VALIDATORS.NONE;
        const result = validator(rawValue, {
            prefix_value: fieldRule.prefixValue,
        });
        const normalizedValue = result.normalizedValue || "";

        if (fieldRule.isMandatory && !normalizedValue) {
            errors.push({
                fieldKey: fieldRule.fieldKey,
                fieldLabel: fieldRule.fieldNameId,
                message: `${fieldRule.fieldNameId} wajib diisi`,
            });
        }

        if (normalizedValue && !result.valid) {
            errors.push({
                fieldKey: fieldRule.fieldKey,
                fieldLabel: fieldRule.fieldNameId,
                message: `${fieldRule.fieldNameId} tidak sesuai rule ${fieldRule.validationRuleType}`,
            });
        }

        if (
            normalizedValue &&
            fieldRule.maxLength &&
            normalizedValue.length > fieldRule.maxLength
        ) {
            errors.push({
                fieldKey: fieldRule.fieldKey,
                fieldLabel: fieldRule.fieldNameId,
                message: `${fieldRule.fieldNameId} melebihi ${fieldRule.maxLength} karakter`,
            });
        }

        normalizedValues[fieldRule.fieldKey] = normalizedValue;
        if (normalizedValue) {
            descriptionParts.push(normalizedValue);
        }
    }

    const fullDescription = normalizeWhitespace(descriptionParts.join(" "));

    return {
        errors,
        normalizedValues,
        fullDescription,
        materialDescription: fullDescription,
    };
};

// ===========================================================================
// Material request form schema (one "Specification" section from template).
// ===========================================================================

const resolveSectionTitle = sectionKey =>
    SECTION_TITLES[sectionKey] ||
    String(sectionKey || "")
        .split("_")
        .filter(Boolean)
        .map(token => token.charAt(0).toUpperCase() + token.slice(1))
        .join(" ");

const ensureSection = (sections, sectionKey) => {
    if (!sections.has(sectionKey)) {
        sections.set(sectionKey, {
            key: sectionKey,
            title: resolveSectionTitle(sectionKey),
            fields: [],
        });
    }

    return sections.get(sectionKey);
};

const pushTemplateField = (sections, templateFieldRule) => {
    const section = ensureSection(sections, "specification");

    section.fields.push({
        kind: "template_field",
        fieldKey: templateFieldRule.fieldKey,
        fieldCode: templateFieldRule.fieldCode ?? null,
        fieldId: templateFieldRule.fieldId ?? null,
        label: templateFieldRule.fieldNameId,
        helperText: templateFieldRule.ruleDetail || null,
        placeholder: null,
        dataType: templateFieldRule.dataType || "TEXT",
        sectionKey: "specification",
        displayOrder: templateFieldRule.fieldOrder ?? 0,
        isRequired: Boolean(templateFieldRule.isMandatory),
        validationRuleType: templateFieldRule.validationRuleType ?? null,
        prefixValue: templateFieldRule.prefixValue ?? null,
        maxLength: templateFieldRule.maxLength ?? null,
        ruleDetail: templateFieldRule.ruleDetail ?? null,
    });
};

const sortSections = sections =>
    Array.from(sections.values())
        .map(section => ({
            ...section,
            fields: [...section.fields].sort((left, right) => {
                if (left.displayOrder !== right.displayOrder) {
                    return left.displayOrder - right.displayOrder;
                }

                return left.fieldKey.localeCompare(right.fieldKey);
            }),
        }))
        .sort((left, right) => {
            const leftIndex = SECTION_ORDER.indexOf(left.key);
            const rightIndex = SECTION_ORDER.indexOf(right.key);

            if (leftIndex !== -1 || rightIndex !== -1) {
                const safeLeftIndex =
                    leftIndex === -1 ? Number.MAX_SAFE_INTEGER : leftIndex;
                const safeRightIndex =
                    rightIndex === -1 ? Number.MAX_SAFE_INTEGER : rightIndex;

                if (safeLeftIndex !== safeRightIndex) {
                    return safeLeftIndex - safeRightIndex;
                }
            }

            return left.title.localeCompare(right.title);
        });

const buildMaterialFormSchema = ({
    materialGroup = null,
    subgroups = [],
    template = null,
}) => {
    const sections = new Map();

    const templateFields = Array.isArray(template?.fields)
        ? template.fields
        : [];
    for (const templateFieldRule of templateFields) {
        pushTemplateField(sections, templateFieldRule);
    }

    return {
        materialGroup,
        template,
        subgroups,
        sections: sortSections(sections),
    };
};


// ===========================================================================
// IN-SCOPE FOUNDATION (moved verbatim from models/MaterialModel.js, M4).
// SQL builders, step row helpers, attachment helpers, query constants, and the
// approval-edit patch builder used by the in-scope single/mass request methods.
// ===========================================================================

const resolveSingleRequestMaterialCode = source => {
    if (!source || typeof source !== "object") {
        return null;
    }

    const directMaterialCode = String(
        source.material_code ?? source.materialCode ?? ""
    ).trim();

    if (directMaterialCode) {
        return directMaterialCode;
    }

    const requestFields = {
        ...((source.template_payload ?? source.templatePayload ?? source)
            .requestFields || {}),
    };
    const payloadMaterialCode = String(
        requestFields.material_number ??
            requestFields.material_code ??
            requestFields.materialCode ??
            ""
    ).trim();

    return payloadMaterialCode || null;
};

const SINGLE_REQUEST_MAX_ATTACHMENTS = 3;
const SINGLE_REQUEST_PUBLIC_DIRECTORY = path.join(
    path.resolve(),
    "backend",
    "public"
);
const SINGLE_REQUEST_ATTACHMENT_ROOT = path.posix.join(
    "attachments",
    "single-request"
);
const MASS_REQUEST_PUBLIC_DIRECTORY = path.join(
    path.resolve(),
    "backend",
    "public"
);
const MASS_REQUEST_ATTACHMENT_ROOT = path.posix.join(
    "attachments",
    "mass-request"
);
const formatAttachmentDateSegment = (date = new Date()) => {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
};
const isRawSqlExpression = value =>
    Boolean(
        value &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            value.__sql === "NOW()"
    );

const LOCKED_SINGLE_REQUEST_APPROVAL_SNAPSHOT_QUERY = `SELECT
            r.id AS request_id,
            r.request_no,
            r.assigned_to,
            r.created_by,
            r.created_at,
            r.status,
            r.sap_push_status,
            r.sap_error_msg,
            r.ticket_type,
            ${SINGLE_REQUEST_MATERIAL_CODE_SQL} AS material_code,
            r.final_code,
            r.change_extend_reason,
            mig.code AS material_group_code,
            mis.code AS material_sub_group_code,
            r.created_by AS requester_user_id,
            r.rework_stage,
            r.rework_by_user_id,
            r.rework_at,
            r.rework_reason,
            r.material_group_id,
            r.material_sub_group_id,
            r.plant_code,
            r.sloc_code,
            r.material_description,
            r.base_uom,
            r.long_text_1,
            r.long_text_2,
            r.long_text_3,
            r.template_payload
        FROM mat_single_request r
        LEFT JOIN mat_item_group mig ON mig.id = r.material_group_id
        LEFT JOIN mat_item_sub_group mis ON mis.id = r.material_sub_group_id
        WHERE r.id = $1
        FOR UPDATE OF r`;

const getLockedSingleRequestApprovalSnapshot = async (client, requestId) => {
    const result = await client.query(
        LOCKED_SINGLE_REQUEST_APPROVAL_SNAPSHOT_QUERY,
        [requestId]
    );

    if (result.rows.length === 0) {
        throw Object.assign(new Error("Single request not found"), { statusCode: 404, code: "SINGLE_REQUEST_NOT_FOUND" });
    }

    return result.rows[0];
};

// Group and sub-group codes are joined from the master tables, never stored on
// the request row, so a snapshot taken before an edit still carries the old
// codes. Re-reads them for whatever ids the request currently holds.
const loadSingleRequestGroupCodes = async (client, requestId) => {
    const result = await client.query(
        `SELECT
            mig.code AS material_group_code,
            mis.code AS material_sub_group_code
        FROM mat_single_request r
        LEFT JOIN mat_item_group mig ON mig.id = r.material_group_id
        LEFT JOIN mat_item_sub_group mis ON mis.id = r.material_sub_group_id
        WHERE r.id = $1`,
        [requestId]
    );

    return result.rows[0] || {};
};

const updateSingleRequestColumns = async (client, requestId, patch = {}) => {
    const patchFields = Object.keys(patch);

    if (patchFields.length === 0) {
        return;
    }

    const assignments = [];
    const params = [requestId];
    let paramIndex = 2;

    for (const field of patchFields) {
        const value = patch[field];

        if (isRawSqlExpression(value)) {
            assignments.push(`${field} = ${value.__sql}`);
            continue;
        }

        assignments.push(`${field} = $${paramIndex}`);
        params.push(value);
        paramIndex += 1;
    }

    await client.query(
        `UPDATE mat_single_request
        SET ${assignments.join(", ")},
            updated_at = NOW()
        WHERE id = $1`,
        params
    );
};

// =====================================================================
// Dynamic-approver step engine — DB helpers (mat_*_approval_step tables).
// The new approval flow routes EXCLUSIVELY through these step rows; the
// legacy approval_1/2/3_* columns are no longer read or written here.
// =====================================================================

const loadRequesterChain = async (client, requesterUserId) => {
    const result = await client.query(
        `SELECT level, approver_user_id
           FROM mat_approvers_matrix_level
          WHERE requester_user_id = $1
          ORDER BY level`,
        [requesterUserId]
    );

    return result.rows.map(row => ({
        level: row.level,
        approverUserId: row.approver_user_id,
    }));
};

const insertSingleRequestApprovalSteps = async (client, requestId, plan = []) => {
    for (const step of plan) {
        await client.query(
            `INSERT INTO mat_single_request_approval_step (
                request_id,
                level,
                kind,
                approver_user_id,
                status,
                created_at,
                updated_at
            ) VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
            [
                requestId,
                step.level,
                step.kind,
                step.approverUserId ?? null,
                step.status ?? "WAITING",
            ]
        );
    }
};

const loadSingleRequestSteps = async (
    client,
    requestId,
    { forUpdate = false } = {}
) => {
    const result = await client.query(
        `SELECT
            s.id,
            s.request_id,
            s.level,
            s.kind,
            s.approver_user_id,
            s.claimed_at,
            s.status,
            s.acted_at,
            s.remark,
            COALESCE(au.fullname, au.username, s.approver_user_id) AS approver_name,
            au.email AS approver_email
         FROM mat_single_request_approval_step s
         LEFT JOIN ${MATERIAL_PEOPLE_SQL} au ON au.user_id = s.approver_user_id
         WHERE s.request_id = $1
         ORDER BY s.level${forUpdate ? "\n         FOR UPDATE OF s" : ""}`,
        [requestId]
    );

    return result.rows;
};

const updateSingleRequestStepRow = async (client, stepId, patch = {}) => {
    const assignments = [];
    const params = [stepId];
    let paramIndex = 2;

    for (const field of Object.keys(patch)) {
        const value = patch[field];

        if (isRawSqlExpression(value)) {
            assignments.push(`${field} = ${value.__sql}`);
            continue;
        }

        assignments.push(`${field} = $${paramIndex}`);
        params.push(value);
        paramIndex += 1;
    }

    if (assignments.length === 0) {
        return;
    }

    await client.query(
        `UPDATE mat_single_request_approval_step
         SET ${assignments.join(", ")},
             updated_at = NOW()
         WHERE id = $1`,
        params
    );
};

// Atomic single-winner grab of the open MDM step. Returns true iff this actor
// won the claim (i.e. the step was still unclaimed and got assigned to them).
const claimMdmSingleRequestStep = async (client, stepId, actorUserId) => {
    const result = await client.query(
        `UPDATE mat_single_request_approval_step
         SET approver_user_id = $2,
             claimed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
           AND kind = 'MDM'
           AND approver_user_id IS NULL
         RETURNING id`,
        [stepId, actorUserId]
    );

    return result.rowCount === 1;
};

// --- Mass-item row helpers (mat_mass_request_item) -------------------------
// A batch is written with one statement per table rather than one per row: the
// database is remote, so a statement costs a network round trip regardless of
// how many rows it carries, and a per-row loop makes submit time grow linearly
// with the batch while holding the transaction open the whole time.

// Reserves `count` ids in one call. The caller derives request_no from each id
// (3000000000 + id) and pairs ids with item_no by position, so the ids are
// returned sorted and nothing downstream depends on statement result order.
const allocateMassItemIds = async (client, count) => {
    if (count < 1) {
        return [];
    }

    const result = await client.query(
        `SELECT nextval(pg_get_serial_sequence('mat_mass_request_item', 'id')) AS next_id
         FROM generate_series(1, $1)`,
        [count]
    );

    return result.rows
        .map(row => Number(row.next_id))
        .sort((a, b) => a - b);
};

const insertMassRequestItems = async (client, items = []) => {
    if (items.length < 1) {
        return;
    }

    await client.query(
        `INSERT INTO mat_mass_request_item (
            id,
            mass_request_id,
            item_no,
            request_no,
            ticket_type,
            plant_code,
            sloc_code,
            material_group,
            material_sub_group,
            material_description,
            po_text,
            base_uom,
            spesifikasi_tambahan,
            status,
            assigned_to,
            created_by,
            created_at,
            updated_at
        )
        SELECT
            t.id,
            t.mass_request_id,
            t.item_no,
            t.request_no,
            t.ticket_type,
            t.plant_code,
            t.sloc_code,
            t.material_group,
            t.material_sub_group,
            t.material_description,
            t.po_text,
            t.base_uom,
            t.spesifikasi_tambahan,
            'Submit',
            t.assigned_to,
            t.created_by,
            NOW(),
            NOW()
        FROM unnest(
            $1::bigint[], $2::bigint[], $3::int[], $4::text[], $5::text[],
            $6::text[], $7::text[], $8::text[], $9::text[], $10::text[],
            $11::text[], $12::text[], $13::text[], $14::text[], $15::text[]
        ) AS t(
            id, mass_request_id, item_no, request_no, ticket_type,
            plant_code, sloc_code, material_group, material_sub_group,
            material_description, po_text, base_uom, spesifikasi_tambahan,
            assigned_to, created_by
        )`,
        [
            items.map(item => item.id),
            items.map(item => item.massRequestId),
            items.map(item => item.itemNo),
            items.map(item => item.requestNo),
            items.map(item => item.ticketType),
            items.map(item => item.plantCode),
            items.map(item => item.slocCode),
            items.map(item => item.materialGroup),
            items.map(item => item.materialSubGroup),
            items.map(item => item.materialDescription),
            items.map(item => item.poText),
            items.map(item => item.baseUom),
            items.map(item => item.spesifikasiTambahan),
            items.map(item => item.assignedTo),
            items.map(item => item.createdBy),
        ]
    );
};

// --- Mass-item step helpers (mat_mass_request_item_approval_step) ---------

const insertMassItemApprovalSteps = async (client, itemId, plan = []) => {
    for (const step of plan) {
        await client.query(
            `INSERT INTO mat_mass_request_item_approval_step (
                item_id,
                level,
                kind,
                approver_user_id,
                status,
                created_at,
                updated_at
            ) VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
            [
                itemId,
                step.level,
                step.kind,
                step.approverUserId ?? null,
                step.status ?? "WAITING",
            ]
        );
    }
};

// Every item in a batch shares one plan, so the step rows are the cross-product
// of the item ids and that plan. One statement writes all of them; the per-item
// helper above stays for callers that add steps to a single item.
const insertMassItemApprovalStepsBatch = async (
    client,
    itemIds = [],
    plan = []
) => {
    if (itemIds.length < 1 || plan.length < 1) {
        return;
    }

    const rows = [];
    for (const itemId of itemIds) {
        for (const step of plan) {
            rows.push({
                itemId,
                level: step.level,
                kind: step.kind,
                approverUserId: step.approverUserId ?? null,
                status: step.status ?? "WAITING",
            });
        }
    }

    await client.query(
        `INSERT INTO mat_mass_request_item_approval_step (
            item_id,
            level,
            kind,
            approver_user_id,
            status,
            created_at,
            updated_at
        )
        SELECT t.item_id, t.level, t.kind, t.approver_user_id, t.status, NOW(), NOW()
        FROM unnest($1::bigint[], $2::int[], $3::text[], $4::text[], $5::text[])
            AS t(item_id, level, kind, approver_user_id, status)`,
        [
            rows.map(row => row.itemId),
            rows.map(row => row.level),
            rows.map(row => row.kind),
            rows.map(row => row.approverUserId),
            rows.map(row => row.status),
        ]
    );
};

// Load the step rows for the FIRST item of a batch (all items share the plan).
// Atomic single-winner grab of the open MDM step across ALL items of a batch.
// Only succeeds when none of the batch's MDM steps have been claimed yet. Not
// keyed on the level: a per-item replaced chain moves an item's MDM step to its
// own level, and one grab still covers the whole batch.
const claimMdmMassItemStep = async (client, massRequestId, actorUserId) => {
    const result = await client.query(
        `UPDATE mat_mass_request_item_approval_step s
         SET approver_user_id = $2,
             claimed_at = NOW(),
             updated_at = NOW()
         FROM mat_mass_request_item i
         WHERE s.item_id = i.id
           AND i.mass_request_id = $1
           AND s.kind = 'MDM'
           AND s.approver_user_id IS NULL
         RETURNING s.id`,
        [massRequestId, actorUserId]
    );

    return result.rowCount > 0;
};

// --- Per-item mass engine ----------------------------------------------------
// Every item of a batch carries its own step rows. Through the manual stages the
// items move together; at Master Data each item gets its own decision (approve /
// rework / reject), so from there a batch can hold items at different points:
// some DONE, some back with the requester, some re-climbing a replaced chain,
// some still waiting. Every action therefore resolves the ITEMS it applies to
// (its cohort) from the per-item state, rather than reading the first item and
// fanning its change out over the whole batch.

const MASS_ITEM_STATUS = Object.freeze({
    SUBMIT: "SUBMIT",
    REWORK: "REWORK",
    DONE: "DONE",
    CANCEL: "CANCEL",
});

const normalizeMassItemStatus = value =>
    String(value ?? "").trim().toUpperCase();

const buildMassActionError = (message, code, statusCode) =>
    Object.assign(new Error(message), { statusCode, code });

// The batch's lock anchor: its first item, FOR UPDATE. Every mass action takes
// this same row lock before reading the batch, so two actions on one batch
// serialize here. Its request_no is the batch's rework-mail thread identity
// (see the [VMS#...] token note in migration/20260807_rework_email_thread.sql),
// and every item shares created_by.
const lockMassRequestAnchor = async (client, massRequestId) => {
    const lockResult = await client.query(
        `SELECT i.id, i.request_no, i.created_by
         FROM mat_mass_request_item i
         WHERE i.mass_request_id = $1
         ORDER BY i.item_no ASC
         LIMIT 1
         FOR UPDATE OF i`,
        [massRequestId]
    );

    if (lockResult.rows.length === 0) {
        throw buildMassActionError(
            "Mass request not found",
            "MASS_REQUEST_NOT_FOUND",
            404
        );
    }

    return lockResult.rows[0];
};

// Pure: pair every item row with its own sorted step rows and active step.
const buildMassBatchState = (itemRows = [], stepRows = []) => {
    const stepsByItemId = new Map();

    for (const step of Array.isArray(stepRows) ? stepRows : []) {
        const key = String(step.item_id);
        if (!stepsByItemId.has(key)) {
            stepsByItemId.set(key, []);
        }
        stepsByItemId.get(key).push(step);
    }

    return (Array.isArray(itemRows) ? itemRows : []).map(item => {
        const steps = sortSteps(stepsByItemId.get(String(item.id)) || []);
        return { ...item, steps, activeStep: resolveActiveStep(steps) };
    });
};

// Every item of a batch in item_no order, each with its steps. Read after
// lockMassRequestAnchor; `forUpdate` also locks the step rows being moved.
const loadMassBatchState = async (
    client,
    massRequestId,
    { forUpdate = false } = {}
) => {
    const itemsResult = await client.query(
        `SELECT i.id, i.item_no, i.request_no, i.status, i.assigned_to, i.sap_push_status
         FROM mat_mass_request_item i
         WHERE i.mass_request_id = $1
         ORDER BY i.item_no ASC`,
        [massRequestId]
    );
    const stepsResult = await client.query(
        `SELECT
            s.id,
            s.item_id,
            s.level,
            s.kind,
            s.approver_user_id,
            s.claimed_at,
            s.status,
            s.acted_at,
            s.remark,
            COALESCE(au.fullname, au.username, s.approver_user_id) AS approver_name,
            au.email AS approver_email
         FROM mat_mass_request_item_approval_step s
         JOIN mat_mass_request_item i ON i.id = s.item_id
         LEFT JOIN ${MATERIAL_PEOPLE_SQL} au ON au.user_id = s.approver_user_id
         WHERE i.mass_request_id = $1
         ORDER BY i.item_no, s.level${forUpdate ? "\n         FOR UPDATE OF s" : ""}`,
        [massRequestId]
    );

    return buildMassBatchState(itemsResult.rows, stepsResult.rows);
};

const isMassItemInFlight = item =>
    normalizeMassItemStatus(item?.status) === MASS_ITEM_STATUS.SUBMIT &&
    Boolean(item?.activeStep);

// Two in-flight items share a lane when one action can move both: the Master
// Data step (one grab covers the whole batch, whatever level a replaced chain
// left it on), or the same manual level held by the same approver.
const massStepLaneKey = step => {
    if (!step) {
        return null;
    }

    return stepKindOf(step) === STEP_KINDS.MDM
        ? STEP_KINDS.MDM
        : `${STEP_KINDS.MANUAL}:${Number(step.level)}:${stepApproverUserId(step) ?? ""}`;
};

// Only an in-flight item with an MDM active step needs the DB-backed MDM flag,
// so a manual-stage action never pays for the lookup.
const resolveMassActor = async (
    client,
    batchItems,
    { actorUserId, actorUsername }
) => {
    const needsMdmFlag = batchItems.some(
        item =>
            isMassItemInFlight(item) &&
            stepKindOf(item.activeStep) === STEP_KINDS.MDM
    );

    return {
        actorUserId,
        actorUsername,
        actorIsMdmMaterial: needsMdmFlag
            ? await isActorMdmMaterialUser(client, actorUserId)
            : false,
    };
};

const MASS_ACTION_ERRORS = Object.freeze({
    approve: {
        conflictCode: "MASS_REQUEST_APPROVAL_STATUS_CONFLICT",
        conflictMessage:
            "Mass request can only be approved while status is Submit",
        forbiddenCode: "MASS_REQUEST_APPROVAL_FORBIDDEN",
        forbiddenMessage:
            "Forbidden: only the assigned approver or ADMIN can approve this mass request",
    },
    rework: {
        conflictCode: "MASS_REQUEST_REWORK_STATUS_CONFLICT",
        conflictMessage:
            "Mass request rework can only be requested while status is Submit",
        forbiddenCode: "MASS_REQUEST_REWORK_FORBIDDEN",
        forbiddenMessage:
            "Forbidden: only the assigned approver or ADMIN can request rework on this mass request",
    },
    reject: {
        conflictCode: "MASS_REQUEST_REJECT_STATUS_CONFLICT",
        conflictMessage:
            "Mass request can only be rejected while status is Submit",
        forbiddenCode: "MASS_REQUEST_REJECT_FORBIDDEN",
        forbiddenMessage:
            "Forbidden: only the assigned approver or ADMIN can reject this mass request",
    },
    decide: {
        conflictCode: "MASS_REQUEST_DECIDE_STATUS_CONFLICT",
        conflictMessage: "No item of this mass request is waiting for approval",
        forbiddenCode: "MASS_REQUEST_DECIDE_FORBIDDEN",
        forbiddenMessage:
            "Forbidden: only the Master Data claimer or ADMIN can decide this mass request",
    },
});

const normalizeMassItemIdList = itemIds => {
    if (itemIds === undefined || itemIds === null) {
        return null;
    }

    const list = (Array.isArray(itemIds) ? itemIds : [itemIds])
        .map(id => String(id ?? "").trim())
        .filter(Boolean);

    return list.length > 0 ? [...new Set(list)] : null;
};

/**
 * Resolve the items (the cohort) one mass action applies to.
 *
 * With `itemIds`, exactly those items — each must be in flight, the actor's to
 * act on, and all on the same lane. Without, every in-flight item on the lane
 * of the actor's first actionable item: at a manual stage that is the whole
 * batch, exactly as before items could diverge.
 *
 * @param {object} opts
 * @param {Array}  opts.items    loadMassBatchState rows
 * @param {Array}  [opts.itemIds] mat_mass_request_item ids the caller targets
 * @param {object} opts.actor    { actorUserId, actorUsername, actorIsMdmMaterial }
 * @param {object} opts.errors   one MASS_ACTION_ERRORS entry
 * @returns {Array} the cohort's batch items, in item_no order
 */
const resolveMassActionCohort = ({
    items = [],
    itemIds = null,
    actor = {},
    errors = MASS_ACTION_ERRORS.approve,
} = {}) => {
    const requestedIds = normalizeMassItemIdList(itemIds);

    if (requestedIds) {
        const itemsById = new Map(items.map(item => [String(item.id), item]));
        const cohort = requestedIds
            .map(id => {
                const item = itemsById.get(id);

                if (!item) {
                    throw buildMassActionError(
                        "Item does not belong to this mass request",
                        "MASS_REQUEST_ITEM_NOT_IN_BATCH",
                        400
                    );
                }

                if (!isMassItemInFlight(item)) {
                    throw buildMassActionError(
                        `Item ${item.item_no} is not waiting for approval`,
                        "MASS_REQUEST_ITEM_NOT_PENDING",
                        409
                    );
                }

                if (!canActorActOnStep(item.activeStep, actor)) {
                    throw buildMassActionError(
                        errors.forbiddenMessage,
                        errors.forbiddenCode,
                        403
                    );
                }

                return item;
            })
            .sort((a, b) => Number(a.item_no) - Number(b.item_no));

        const lane = massStepLaneKey(cohort[0].activeStep);
        if (cohort.some(item => massStepLaneKey(item.activeStep) !== lane)) {
            throw buildMassActionError(
                "The selected items are not waiting at the same approval stage",
                "MASS_REQUEST_ITEM_STAGE_MISMATCH",
                409
            );
        }

        return cohort;
    }

    const inFlight = items.filter(isMassItemInFlight);
    const actionable = inFlight.filter(item =>
        canActorActOnStep(item.activeStep, actor)
    );

    if (actionable.length === 0) {
        throw inFlight.length === 0
            ? buildMassActionError(errors.conflictMessage, errors.conflictCode, 409)
            : buildMassActionError(errors.forbiddenMessage, errors.forbiddenCode, 403);
    }

    const lane = massStepLaneKey(actionable[0].activeStep);
    return actionable.filter(item => massStepLaneKey(item.activeStep) === lane);
};

// Apply a step-status patch to the given step rows (one per cohort item). Patch
// values may include raw-SQL sentinels (e.g. NOW()).
const updateMassItemStepRowsById = async (client, stepIds = [], patch = {}) => {
    const ids = stepIds.filter(id => id !== null && id !== undefined);
    const assignments = [];
    const params = [ids];
    let paramIndex = 2;

    for (const field of Object.keys(patch)) {
        const value = patch[field];

        if (isRawSqlExpression(value)) {
            assignments.push(`${field} = ${value.__sql}`);
            continue;
        }

        assignments.push(`${field} = $${paramIndex}`);
        params.push(value);
        paramIndex += 1;
    }

    if (ids.length === 0 || assignments.length === 0) {
        return;
    }

    await client.query(
        `UPDATE mat_mass_request_item_approval_step s
         SET ${assignments.join(", ")},
             updated_at = NOW()
         WHERE s.id = ANY($1::bigint[])`,
        params
    );
};

// Move the given items' header. Items of one cohort can land on different next
// stages, so callers group them by destination first (planMassApprovalDestinations).
// Terminal completion also flags the items for the Oracle SAP-staging push.
const updateMassItemHeaders = async (
    client,
    massRequestId,
    itemIds,
    { status, assignedTo, markSapPending = false }
) => {
    const result = await client.query(
        `UPDATE mat_mass_request_item
         SET status = $2,
             assigned_to = $3,${
                 markSapPending
                     ? "\n             sap_push_status = 'PENDING',"
                     : ""
             }
             updated_at = NOW()
         WHERE mass_request_id = $1
           AND id = ANY($4::bigint[])
         RETURNING id`,
        [massRequestId, status, assignedTo, itemIds]
    );

    return result.rowCount;
};

// Where each approved item goes next. Items of one cohort share the step being
// approved but not necessarily the rest of their chain (an item whose chain was
// replaced at Master Data has its own), so the destination is computed per item
// and grouped for the header write.
const planMassApprovalDestinations = cohort => {
    const groups = new Map();

    for (const item of cohort) {
        const nextSteps = item.steps.map(step =>
            step.id === item.activeStep.id
                ? { ...step, status: STEP_STATUS.APPROVED }
                : step
        );
        const nextActive = resolveActiveStep(nextSteps);
        const status = nextActive ? "Submit" : "DONE";
        const assignedTo = nextActive ? stepLabel(nextActive) : "Completed";
        const key = `${status}|${assignedTo}`;

        if (!groups.has(key)) {
            groups.set(key, {
                status,
                assignedTo,
                completed: !nextActive,
                itemIds: [],
            });
        }
        groups.get(key).itemIds.push(item.id);
    }

    return [...groups.values()];
};

// A request comment covers the whole batch; when an action touched only some of
// its items the history has to say which ("Item 2, 4: <reason>"). An action on
// every item reads exactly as it did before items could diverge.
const buildMassItemScopeLabel = (cohort = [], batchItems = []) =>
    cohort.length === 0 || cohort.length === batchItems.length
        ? null
        : `Item ${cohort.map(item => item.item_no).join(", ")}`;

const prefixMassItemScope = (comment, scopeLabel) => {
    if (!scopeLabel) {
        return comment;
    }

    const text = String(comment ?? "").trim();
    return text ? `${scopeLabel}: ${text}` : scopeLabel;
};

const MASS_ITEM_EDITABLE_FIELDS = Object.freeze([
    "material_description",
    "base_uom",
    "plant_code",
    "sloc_code",
    "material_group",
    "material_sub_group",
    "po_text",
    "spesifikasi_tambahan",
]);

const pickMassItemFieldEdits = item => {
    const edits = {};

    for (const field of MASS_ITEM_EDITABLE_FIELDS) {
        if (item[field] !== undefined) {
            edits[field] = item[field];
        }
    }
    // Handle uom -> base_uom mapping
    if (item.uom !== undefined && edits.base_uom === undefined) {
        edits.base_uom = item.uom;
    }

    return edits;
};

// An action may only change the items it moves. A payload entry that edits
// another item of the same batch (or changes its attachments) is refused rather
// than written: that item is DONE, with the requester, someone else's turn, or
// decided differently. Field edits and attachment changes are allowed on
// separate sets because a Master Data rework carries attachments but not edits.
const assertMassItemPayloadWithin = (
    items,
    batchItems,
    { editableItemIds = [], attachableItemIds = editableItemIds } = {}
) => {
    if (!Array.isArray(items)) {
        return;
    }

    const batchItemsById = new Map(
        batchItems.map(item => [String(item.id), item])
    );
    const editable = new Set(editableItemIds.map(id => String(id)));
    const attachable = new Set(attachableItemIds.map(id => String(id)));

    for (const item of items) {
        const batchItem = item?.id ? batchItemsById.get(String(item.id)) : null;

        if (!batchItem) {
            continue;
        }

        const editsFields = Object.keys(pickMassItemFieldEdits(item)).length > 0;
        const changesAttachments =
            normalizeAttachmentInstructions(item.attachments) !== null;

        if (
            (editsFields && !editable.has(String(item.id))) ||
            (changesAttachments && !attachable.has(String(item.id)))
        ) {
            throw buildMassActionError(
                `Item ${batchItem.item_no} cannot be changed by this action`,
                "MASS_REQUEST_ITEM_NOT_EDITABLE",
                409
            );
        }
    }
};

// The payload entries an action applies to: those naming one of
// `allowedItemIds`. An entry naming no item of this batch is kept, so the
// attachment ownership check refuses it instead of it being silently dropped.
const filterMassItemPayload = (items, batchItems, allowedItemIds) => {
    if (!Array.isArray(items)) {
        return items;
    }

    const batchIds = new Set(batchItems.map(item => String(item.id)));
    const allowed = new Set(allowedItemIds.map(id => String(id)));

    return items.filter(
        item =>
            item?.id &&
            (allowed.has(String(item.id)) || !batchIds.has(String(item.id)))
    );
};

// mat_mass_request_item column -> the mass grid field the master check knows.
const MASS_ITEM_COLUMN_TO_GRID_FIELD = Object.freeze({
    plant_code: "plant",
    sloc_code: "sloc",
    material_group: "materialGroup",
    base_uom: "uom",
    material_description: "description",
    po_text: "poText",
});
const MASS_GRID_FIELD_TO_ITEM_COLUMN = Object.freeze({
    plant: "plant_code",
    sloc: "sloc_code",
    uom: "base_uom",
});

// The master-data check for an edit (approver correction or requester rework):
// the fields being changed are checked the same way a fresh upload is, and a
// sloc is re-checked whenever its plant changes. Unchanged fields are left
// alone, so an edit to one field never trips over a legacy value in another.
// Throws 400 MASS_REQUEST_ITEM_MASTER_INVALID naming each item; otherwise
// returns item id -> { column: value in the master's spelling }.
const validateMassItemFieldEdits = async (client, massRequestId, items) => {
    const edited = items
        .filter(item => item?.id)
        .map(item => ({ item, edits: pickMassItemFieldEdits(item) }))
        .filter(({ edits }) => Object.keys(edits).length > 0);

    if (edited.length === 0) {
        return new Map();
    }

    const { rows: currentRows } = await client.query(
        `SELECT id, item_no, plant_code, sloc_code
         FROM mat_mass_request_item
         WHERE mass_request_id = $1
           AND id = ANY($2::bigint[])`,
        [massRequestId, edited.map(({ item }) => String(item.id))]
    );
    const currentById = new Map(currentRows.map(row => [String(row.id), row]));

    const entries = [];
    for (const { item, edits } of edited) {
        const current = currentById.get(String(item.id));
        // Not an item of this batch: the UPDATE below cannot touch it either.
        if (!current) continue;

        const merged = column =>
            Object.prototype.hasOwnProperty.call(edits, column)
                ? edits[column]
                : current[column];
        const fields = Object.keys(edits)
            .map(column => MASS_ITEM_COLUMN_TO_GRID_FIELD[column])
            .filter(Boolean);
        if (fields.includes("plant") && !fields.includes("sloc")) {
            fields.push("sloc");
        }
        if (fields.length === 0) continue;

        entries.push({
            key: String(item.id),
            itemNo: current.item_no,
            fields,
            values: {
                plant: merged("plant_code"),
                sloc: merged("sloc_code"),
                materialGroup: edits.material_group,
                uom: edits.base_uom,
                description: edits.material_description,
                poText: edits.po_text,
            },
        });
    }

    const { errors, canonical } = await validateMassRowsAgainstMasters(
        client,
        entries,
        { requireFilled: true }
    );

    if (errors.length > 0) {
        const itemNoByKey = new Map(entries.map(e => [e.key, e.itemNo]));
        const detailed = errors.map(({ key, fieldKey, message }) => ({
            itemId: key,
            itemNo: itemNoByKey.get(key),
            fieldKey,
            message,
        }));
        throw Object.assign(
            buildMassActionError(
                detailed
                    .map(error => `Item ${error.itemNo}: ${error.message}`)
                    .join(" "),
                "MASS_REQUEST_ITEM_MASTER_INVALID",
                400
            ),
            { errors: detailed }
        );
    }

    const columnsById = new Map();
    for (const [key, values] of canonical) {
        const columns = {};
        for (const [field, value] of Object.entries(values)) {
            const column = MASS_GRID_FIELD_TO_ITEM_COLUMN[field];
            if (column) columns[column] = value;
        }
        columnsById.set(key, columns);
    }
    return columnsById;
};

// Write the editable fields of the given items (an approver's or the
// requester's corrections). Callers pass only items the action may change.
const applyMassItemFieldEdits = async (client, massRequestId, items) => {
    if (!Array.isArray(items)) {
        return;
    }

    const canonicalById = await validateMassItemFieldEdits(
        client,
        massRequestId,
        items
    );

    for (const item of items) {
        if (!item?.id) continue;

        const edits = pickMassItemFieldEdits(item);
        // Only overwrite a column this edit actually sets: a re-checked sloc
        // (its plant changed) keeps whatever the payload did or did not send.
        for (const [column, value] of Object.entries(
            canonicalById.get(String(item.id)) || {}
        )) {
            if (Object.prototype.hasOwnProperty.call(edits, column)) {
                edits[column] = value;
            }
        }
        const editEntries = Object.entries(edits);
        if (editEntries.length === 0) continue;

        const setClauses = editEntries.map(([field], i) => `${field} = $${i + 3}`);
        setClauses.push("updated_at = NOW()");

        await client.query(
            `UPDATE mat_mass_request_item
             SET ${setClauses.join(", ")}
             WHERE id = $1 AND mass_request_id = $2`,
            [item.id, massRequestId, ...editEntries.map(([, value]) => value)]
        );
    }
};

// --- Mass-item final code helpers (DB side) --------------------------------

// Resolve every item's material group / sub group CODE in ONE query. The item
// table stores those two as free text (the grid writes a display name on some
// builds, a code on others), while the final-code composer needs the bare
// 3-digit codes — the two LATERAL fragments accept every shape the UI can have
// written. A NULL code means "unresolvable"; the composer turns that into a 409
// naming the item. Scoped to `itemIds` — only the items being approved get a
// code; the rest of the batch is reworked, rejected or already done.
const loadMassItemGroupCodes = async (client, massRequestId, itemIds) => {
    const result = await client.query(
        `SELECT
            i.id AS item_id,
            i.item_no,
            i.request_no,
            mig.code AS material_group_code,
            mis.code AS material_sub_group_code
         FROM mat_mass_request_item i
         ${MASS_ITEM_GROUP_CODE_LATERAL_SQL}
         ${MASS_ITEM_SUB_GROUP_CODE_LATERAL_SQL}
         WHERE i.mass_request_id = $1
           AND i.id = ANY($2::bigint[])
         ORDER BY i.item_no ASC`,
        [massRequestId, itemIds]
    );

    return result.rows;
};

// Uniqueness guard for a composed batch, mirroring the single-request one
// (approveSingleRequestByAdmin): a code must not collide with an existing SAP
// material, nor with a final_code already taken by another request still on its
// way to SAP. A CANCELled request/item releases its code — it is terminal, so
// it can never reach SAP and claim the code back. Batched with = ANY(...) so a
// 10-item batch costs 3 round-trips instead of 30; the offending item_no is
// recovered from the plan for the message.
const assertMassFinalCodePlanIsAvailable = async (
    client,
    { plan = [] } = {}
) => {
    const codes = plan.map(entry => entry.final_code).filter(Boolean);

    if (codes.length === 0) {
        return;
    }

    const itemNoByCode = new Map(
        plan.map(entry => [entry.final_code, entry.item_no])
    );
    const conflict = (code, detail) => {
        throw buildMassFinalCodeError(
            `Item ${itemNoByCode.get(code)}: ${detail}`,
            "MASS_REQUEST_FINAL_CODE_ALREADY_EXISTS"
        );
    };

    const sapDuplicate = await client.query(
        `SELECT code FROM mat_sap_data WHERE code = ANY($1::text[]) LIMIT 1`,
        [codes]
    );
    if (sapDuplicate.rowCount > 0) {
        const code = sapDuplicate.rows[0].code;
        conflict(
            code,
            `material code ${code} already exists in SAP master data. Use a different running number.`
        );
    }

    const singleDuplicate = await client.query(
        `SELECT request_no, final_code
         FROM mat_single_request
         WHERE final_code = ANY($1::text[])
           AND UPPER(COALESCE(status, '')) <> 'CANCEL'
         LIMIT 1`,
        [codes]
    );
    if (singleDuplicate.rowCount > 0) {
        const row = singleDuplicate.rows[0];
        conflict(
            row.final_code,
            `material code ${row.final_code} is already used by request ${row.request_no}. Use a different running number.`
        );
    }

    // Skips only the items being rewritten right now (a SAP-error resubmit
    // re-approval still carries their previous codes, so they must not collide
    // with themselves). Their siblings in this same batch are checked like any
    // other item: Master Data decides items one by one, so a sibling approved
    // earlier already holds its code.
    const massDuplicate = await client.query(
        `SELECT request_no, item_no, final_code
         FROM mat_mass_request_item
         WHERE final_code = ANY($1::text[])
           AND id <> ALL($2::bigint[])
           AND UPPER(COALESCE(status, '')) <> 'CANCEL'
         LIMIT 1`,
        [codes, plan.map(entry => entry.item_id)]
    );
    if (massDuplicate.rowCount > 0) {
        const row = massDuplicate.rows[0];
        conflict(
            row.final_code,
            `material code ${row.final_code} is already used by mass request item ${row.request_no}. Use a different running number.`
        );
    }
};

const applyMassItemFinalCodes = async (client, { massRequestId, plan = [] }) => {
    for (const entry of plan) {
        await client.query(
            `UPDATE mat_mass_request_item
             SET final_code = $3,
                 updated_at = NOW()
             WHERE id = $1 AND mass_request_id = $2`,
            [entry.item_id, massRequestId, entry.final_code]
        );
    }
};

// --- Mass cohort actions (inside the caller's transaction) -------------------
// One per decision. Each moves exactly the cohort it is handed (see
// resolveMassActionCohort) and records its own request comment; the callers own
// BEGIN/COMMIT and every post-commit side effect (mail, SAP push, file cleanup).

// Approve the cohort's active step. At the Master Data step this also composes
// and stores each approved item's final code; an item whose chain ends here is
// DONE and flagged for the SAP-staging push.
const applyMassApproval = async (
    client,
    {
        massRequestId,
        batchItems,
        cohort,
        actorUserId,
        remark,
        finalCodeSuffixes,
        attachmentNote = null,
    }
) => {
    const leadStep = cohort[0].activeStep;
    const stage = stepLabel(leadStep);
    const isMdmStep = stepKindOf(leadStep) === STEP_KINDS.MDM;
    const cohortItemIds = cohort.map(item => item.id);
    const stepIds = cohort.map(item => item.activeStep.id);

    // Per-item final codes: only at the Master Data step (always the last step
    // of the plan, and a mass batch is Create-only, so every approved item needs
    // a code). The caller applies the item edits first — the MDM approver can
    // fix an item's group/sub group in the same action that assigns the running
    // number, and the code must follow the group the item ends up with.
    const finalCodePlan = isMdmStep
        ? buildMassRequestFinalCodePlan({
              finalCodeSuffixes,
              items: await loadMassItemGroupCodes(
                  client,
                  massRequestId,
                  cohortItemIds
              ),
          })
        : [];

    if (finalCodePlan.length > 0) {
        await assertMassFinalCodePlanIsAvailable(client, {
            plan: finalCodePlan,
        });
        await applyMassItemFinalCodes(client, {
            massRequestId,
            plan: finalCodePlan,
        });
    }

    // Mark this stage APPROVED on each cohort item's step row. For MDM, record
    // the approver (claimer or this actor).
    await updateMassItemStepRowsById(
        client,
        stepIds,
        buildMassStepApprovePatch({ remark }).step
    );
    if (isMdmStep) {
        await client.query(
            `UPDATE mat_mass_request_item_approval_step s
             SET approver_user_id = COALESCE(s.approver_user_id, $2),
                 updated_at = NOW()
             WHERE s.id = ANY($1::bigint[])`,
            [stepIds, actorUserId ?? null]
        );
    }

    const destinations = planMassApprovalDestinations(cohort);
    let updatedCount = 0;
    let completedCount = 0;

    for (const destination of destinations) {
        updatedCount += await updateMassItemHeaders(
            client,
            massRequestId,
            destination.itemIds,
            {
                status: destination.status,
                assignedTo: destination.assignedTo,
                markSapPending: destination.completed,
            }
        );
        if (destination.completed) {
            completedCount += destination.itemIds.length;
        }
    }

    await insertRequestComment(client, {
        requestKind: REQUEST_COMMENT_KINDS.MASS,
        requestId: massRequestId,
        eventType: REQUEST_COMMENT_EVENTS.APPROVE,
        stage,
        actorUserId,
        comment: prefixMassItemScope(
            appendCommentNote(remark, attachmentNote),
            buildMassItemScopeLabel(cohort, batchItems)
        ),
    });

    const leadDestination = destinations.find(destination =>
        destination.itemIds.includes(cohort[0].id)
    );

    return {
        stage,
        status: leadDestination.status,
        assigned_to: leadDestination.assignedTo,
        item_ids: cohortItemIds,
        updated_count: updatedCount,
        completed_count: completedCount,
        final_codes: finalCodePlan.map(entry => ({
            item_no: entry.item_no,
            request_no: entry.request_no,
            final_code: entry.final_code,
        })),
    };
};

// Rework the cohort, in one of three modes:
//   - no `newApprovers`              -> back to the requester (items Rework);
//   - `newApprovers`, no mail        -> Master Data replaces the cohort items'
//                                       MANUAL chain; they re-climb it while the
//                                       rest of the batch stays where it is;
//   - `newApprovers` + `mailContent` -> "via email" is CORRESPONDENCE ONLY
//                                       (product decision 2026-08-07): nothing is
//                                       reassigned, the caller sends the mail
//                                       after COMMIT.
const applyMassRework = async (
    client,
    {
        massRequestId,
        batchItems,
        cohort,
        actorUserId,
        requesterUserId,
        reason,
        newApprovers,
        mailContent,
        attachmentNote = null,
    }
) => {
    const leadStep = cohort[0].activeStep;
    const stage = stepLabel(leadStep);
    const scopeLabel = buildMassItemScopeLabel(cohort, batchItems);
    const cohortItemIds = cohort.map(item => item.id);
    const stepIds = cohort.map(item => item.activeStep.id);

    if (isChainReplaceRequested(newApprovers)) {
        const plan = buildStepChainReplacePlan({
            steps: cohort[0].steps,
            activeStep: leadStep,
            newApprovers,
            requesterUserId,
            actorUserId,
            reason,
            codePrefix: "MASS_REQUEST",
        });

        const approverEmails = await assertActiveApproverUsersExist(
            client,
            plan.approverIds,
            "MASS_REQUEST"
        );

        // "Via email": the picked person is the mail's recipient, the items
        // stay claimed at Master Data, and `reason` is validated by the plan
        // builder and then dropped. Any staged attachment change the caller
        // already applied is still recorded.
        if (mailContent) {
            if (attachmentNote) {
                await insertRequestComment(client, {
                    requestKind: REQUEST_COMMENT_KINDS.MASS,
                    requestId: massRequestId,
                    eventType: REQUEST_COMMENT_EVENTS.CORRESPONDENCE,
                    stage,
                    actorUserId,
                    comment: prefixMassItemScope(attachmentNote, scopeLabel),
                });
            }

            return {
                mode: "EMAIL",
                stage,
                // The cohort's CURRENT values, unchanged.
                status: cohort[0].status,
                assigned_to: cohort[0].assigned_to ?? stage,
                item_ids: cohortItemIds,
                updated_count: 0,
                approverUserId: plan.approverIds[0],
                approverEmail:
                    approverEmails.get(String(plan.approverIds[0])) ?? null,
            };
        }

        // Order is forced by UNIQUE (item_id, level): drop the cohort's old
        // MANUAL rows, move its surviving MDM rows to N+1, then insert 1..N per
        // item. approver_user_id / claimed_at are not in the MDM patch, so the
        // grab survives the rewrite.
        await client.query(
            `DELETE FROM mat_mass_request_item_approval_step s
             WHERE s.item_id = ANY($1::bigint[])
               AND s.kind = $2`,
            [cohortItemIds, STEP_KINDS.MANUAL]
        );
        await updateMassItemStepRowsById(client, stepIds, plan.mdmStep);
        for (const itemId of cohortItemIds) {
            await insertMassItemApprovalSteps(client, itemId, plan.manualSteps);
        }

        // mat_mass_request_item carries no rework_* columns, so the header
        // write stays status/assigned_to like every other mass action.
        const updatedCount = await updateMassItemHeaders(
            client,
            massRequestId,
            cohortItemIds,
            {
                status: plan.header.status,
                assignedTo: plan.header.assigned_to,
            }
        );

        if (updatedCount === 0) {
            throw buildMassActionError(
                "Mass request is already processed or not waiting for rework",
                "MASS_REQUEST_REWORK_CONFLICT",
                409
            );
        }

        await insertRequestComment(client, {
            requestKind: REQUEST_COMMENT_KINDS.MASS,
            requestId: massRequestId,
            eventType: REQUEST_COMMENT_EVENTS.REWORK,
            stage,
            actorUserId,
            comment: prefixMassItemScope(
                appendCommentNote(plan._meta.reason, attachmentNote),
                scopeLabel
            ),
        });

        return {
            mode: "CHAIN_REPLACE",
            stage,
            status: plan.header.status,
            assigned_to: plan.header.assigned_to,
            item_ids: cohortItemIds,
            updated_count: updatedCount,
            approverIds: plan.approverIds,
            reason: plan._meta.reason,
        };
    }

    const reworkPatch = buildMassStepReworkPatch({
        activeStep: leadStep,
        actorUserId,
        reason,
    });

    await updateMassItemStepRowsById(client, stepIds, reworkPatch.step);
    const updatedCount = await updateMassItemHeaders(
        client,
        massRequestId,
        cohortItemIds,
        {
            status: reworkPatch.header.status,
            assignedTo: reworkPatch.header.assigned_to,
        }
    );

    if (updatedCount === 0) {
        throw buildMassActionError(
            "Mass request is already processed or not waiting for rework",
            "MASS_REQUEST_REWORK_CONFLICT",
            409
        );
    }

    await insertRequestComment(client, {
        requestKind: REQUEST_COMMENT_KINDS.MASS,
        requestId: massRequestId,
        eventType: REQUEST_COMMENT_EVENTS.REWORK,
        stage,
        actorUserId,
        comment: prefixMassItemScope(
            appendCommentNote(reworkPatch.header.rework_reason, attachmentNote),
            scopeLabel
        ),
    });

    return {
        mode: "REQUESTER",
        stage,
        status: reworkPatch.header.status,
        assigned_to: reworkPatch.header.assigned_to,
        item_ids: cohortItemIds,
        updated_count: updatedCount,
        reason: reworkPatch.header.rework_reason,
    };
};

// Reject the cohort: its active step REJECTED, its items CANCEL. Terminal for
// those items only — a CANCELled item releases its final code.
const applyMassReject = async (
    client,
    { massRequestId, batchItems, cohort, actorUserId, reason }
) => {
    const leadStep = cohort[0].activeStep;
    const stage = stepLabel(leadStep);
    const rejectPatch = buildMassStepRejectPatch({
        activeStep: leadStep,
        reason,
    });
    const cohortItemIds = cohort.map(item => item.id);

    await updateMassItemStepRowsById(
        client,
        cohort.map(item => item.activeStep.id),
        rejectPatch.step
    );
    const updatedCount = await updateMassItemHeaders(
        client,
        massRequestId,
        cohortItemIds,
        {
            status: rejectPatch.header.status,
            assignedTo: rejectPatch.header.assigned_to,
        }
    );

    if (updatedCount === 0) {
        throw buildMassActionError(
            "Mass request is already processed or not waiting for rejection",
            "MASS_REQUEST_REJECT_CONFLICT",
            409
        );
    }

    await insertRequestComment(client, {
        requestKind: REQUEST_COMMENT_KINDS.MASS,
        requestId: massRequestId,
        eventType: REQUEST_COMMENT_EVENTS.REJECT,
        stage,
        actorUserId,
        comment: prefixMassItemScope(
            rejectPatch.step.remark,
            buildMassItemScopeLabel(cohort, batchItems)
        ),
    });

    return {
        stage,
        status: rejectPatch.header.status,
        assigned_to: rejectPatch.header.assigned_to,
        item_ids: cohortItemIds,
        updated_count: updatedCount,
    };
};

// Staged per-item attachment changes for the items an action may change,
// carried into the same transaction. Returns the files to clean up either way
// and the removal note the action's comment carries.
const applyMassCohortAttachmentChanges = async (
    client,
    { massRequestId, batchItems, items, allowedItemIds, uploadedBy }
) => {
    const {
        savedFiles,
        removedFilePaths,
        attachmentRemovalNotesByItem,
    } = await applyMassRequestItemAttachmentChanges(client, {
        massRequestId,
        items: filterMassItemPayload(items, batchItems, allowedItemIds),
        uploadedBy,
    });

    return {
        savedFiles,
        removedFilePaths,
        attachmentNote:
            attachmentRemovalNotesByItem.length > 0
                ? attachmentRemovalNotesByItem.join("; ")
                : null,
    };
};

// Master Data's per-item decisions, as submitted from the batch dialog.
const MASS_DECISION_ACTIONS = Object.freeze({
    APPROVE: "APPROVE",
    REWORK: "REWORK",
    REJECT: "REJECT",
});

const buildMassDecisionError = (message, code) =>
    Object.assign(buildMassActionError(message, code, 400), {
        errors: [{ fieldKey: "decisions", message }],
    });

/**
 * Validate and normalize `decisions` ([{ itemId, action }]). Pure body-shape
 * checks; which items are actually waiting is settled under the batch lock.
 *
 * @returns {{ decisions: Array<{itemId: string, action: string}>,
 *             byAction: Record<'APPROVE'|'REWORK'|'REJECT', string[]> }}
 */
const normalizeMassDecisions = decisions => {
    if (!Array.isArray(decisions) || decisions.length === 0) {
        throw buildMassDecisionError(
            "Choose Approve, Rework or Reject for every item",
            "MASS_REQUEST_DECISIONS_REQUIRED"
        );
    }

    const seen = new Set();
    const byAction = {
        [MASS_DECISION_ACTIONS.APPROVE]: [],
        [MASS_DECISION_ACTIONS.REWORK]: [],
        [MASS_DECISION_ACTIONS.REJECT]: [],
    };

    const normalized = decisions.map(entry => {
        const itemId = String(entry?.itemId ?? entry?.item_id ?? "").trim();
        const action = String(entry?.action ?? "").trim().toUpperCase();

        if (!itemId || !MASS_DECISION_ACTIONS[action]) {
            throw buildMassDecisionError(
                "Each decision needs an item and one of Approve, Rework or Reject",
                "MASS_REQUEST_DECISION_INVALID"
            );
        }

        if (seen.has(itemId)) {
            throw buildMassDecisionError(
                "An item can only get one decision",
                "MASS_REQUEST_DECISION_DUPLICATE"
            );
        }

        seen.add(itemId);
        byAction[action].push(itemId);
        return { itemId, action };
    });

    return { decisions: normalized, byAction };
};

// The `notify` block a mass rework response carries. MUST run after COMMIT
// (see buildReworkNotifyResult): the EMAIL mode puts a real mail on the wire to
// the picked recipient, threaded on the batch's anchor item; every other mode
// keeps the inert in-app block.
const notifyMassRework = async (
    client,
    { massRequestId, anchor, rework, notifyChannel, mailContent, actorUserId }
) => {
    if (rework.mode === "EMAIL") {
        return await sendReworkChainReplaceEmail(client, {
            mailContent,
            requestKind: "MASS",
            requestId: Number(massRequestId),
            requestNo: anchor.request_no ?? null,
            approverUserId: rework.approverUserId,
            approverEmail: rework.approverEmail,
            requesterUserId: anchor.created_by ?? null,
            actorUserId,
        });
    }

    // No mail on the EMAIL channel for a rework to the requester: it picks
    // nobody, so there is no address to send to.
    return buildReworkNotifyResult(notifyChannel, {
        massRequestId: Number(massRequestId),
        approverUserIds:
            rework.mode === "CHAIN_REPLACE" ? rework.approverIds : [],
        reason: rework.reason,
    });
};

// Immediate SAP staging push once items completed, mirroring the single flow:
// best-effort and out of the transaction. The items are already committed DONE
// with sap_push_status='PENDING', so a push failure leaves them PENDING
// (recoverable by the next cron tick) and must NOT fail the response.
const pushCompletedMassItemsToSap = async (massRequestId, completedCount) => {
    if (!(Number(completedCount) > 0)) {
        return;
    }

    try {
        await materialSapStagingService.pushPendingMaterialsToSapStaging({
            massRequestId,
            limit: Math.max(Number(completedCount), 1),
        });
    } catch (pushError) {
        console.error(
            `Immediate SAP staging push failed for mass request ${massRequestId}:`,
            pushError
        );
    }
};

const getSingleRequestAttachments = async (client, requestId) => {
    const result = await client.query(
        `SELECT id, file_name, file_path, file_type, uploaded_by
         FROM mat_single_request_attachment
         WHERE request_id = $1
         ORDER BY id`,
        [requestId]
    );

    return result.rows;
};

const insertSingleRequestAttachment = async (
    client,
    requestId,
    requestNo,
    attachment,
    createdAt = new Date(),
    uploadedBy = null
) => {
    const newName =
        attachment.new_name ??
        attachment.newName ??
        (() => {
            throw Object.assign(new Error("Invalid single request attachment upload"), { statusCode: 400, code: "SINGLE_REQUEST_ATTACHMENT_INVALID_UPLOAD" });
        })();
    const safeRelativePath = path.posix.join(
        SINGLE_REQUEST_ATTACHMENT_ROOT,
        formatAttachmentDateSegment(createdAt),
        String(requestNo ?? requestId),
        path.basename(String(newName))
    );
    await client.query(
        `INSERT INTO mat_single_request_attachment (
            request_id,
            file_name,
            file_path,
            file_type,
            uploaded_by,
            created_at
        ) VALUES ($1, $2, $3, $4, $5, NOW())`,
        [
            requestId,
            attachment.file_name ??
                attachment.originalName ??
                attachment.name ??
                null,
            safeRelativePath,
            attachment.file_type ??
                attachment.mimeType ??
                attachment.type ??
            null,
            uploadedBy,
        ]
    );
};

const persistSingleRequestAttachmentFiles = (
    requestId,
    requestNo,
    attachments,
    createdAt = new Date()
) => {
    const savedFiles = [];

    for (const attachment of attachments) {
        const newName = attachment.new_name ?? attachment.newName;
        if (!newName) {
            throw Object.assign(new Error("Invalid single request attachment upload"), { statusCode: 400, code: "SINGLE_REQUEST_ATTACHMENT_INVALID_UPLOAD" });
        }
        const safeRelativePath = path.posix.join(
            SINGLE_REQUEST_ATTACHMENT_ROOT,
            formatAttachmentDateSegment(createdAt),
            String(requestNo ?? requestId),
            path.basename(String(newName))
        );
        const finalPath = path.join(
            SINGLE_REQUEST_PUBLIC_DIRECTORY,
            safeRelativePath
        );
        const finalDir = path.dirname(finalPath);

        if (!fs.existsSync(finalDir)) {
            fs.mkdirSync(finalDir, { recursive: true });
        }

        const rawData = fs.readFileSync(attachment.tempPath);
        fs.writeFileSync(finalPath, rawData);
        savedFiles.push(finalPath);
    }
    return savedFiles;
};

const deleteSingleRequestStoredFiles = filepaths => {
    for (const filepath of filepaths) {
        if (!filepath) {
            continue;
        }

        const absolutePath = path.join(SINGLE_REQUEST_PUBLIC_DIRECTORY, filepath);

        try {
            if (fs.existsSync(absolutePath)) {
                fs.unlinkSync(absolutePath);
            }
        } catch (error) {
            console.error(
                `Failed to delete single request attachment file ${filepath}:`,
                error
            );
        }
    }
};

// Change and Extend tickets never had an attachment UI and carry none, so any
// keep/new instruction against one is a client sending a change it has no
// business sending. Shared by every caller that carries attachment changes
// against a single request (resubmit, approve, rework) — one place decides
// which ticket types support attachments at all.
const assertAttachmentsSupportedForTicketType = (
    ticketType,
    attachmentInstructions
) => {
    if (
        ticketType === SINGLE_REQUEST_TICKET_TYPES.CREATE ||
        !attachmentInstructions
    ) {
        return;
    }

    const keepAttachmentIds = Array.isArray(
        attachmentInstructions.keepAttachmentIds
    )
        ? attachmentInstructions.keepAttachmentIds
        : [];
    const newAttachments = Array.isArray(attachmentInstructions.newAttachments)
        ? attachmentInstructions.newAttachments
        : [];

    if (keepAttachmentIds.length > 0 || newAttachments.length > 0) {
        throw Object.assign(
            new Error(`${ticketType} requests do not support attachments`),
            { statusCode: 400, code: "SINGLE_REQUEST_ATTACHMENT_UNSUPPORTED" }
        );
    }
};

// Pure: resolves a { keepAttachmentIds, newAttachments } instruction against
// the existing row set and enforces the count limit against the RESULTING set
// (kept + new). One definition of "what may be attached, and how many",
// shared by the requester's resubmit path and every reviewer action that also
// carries attachment changes (approve, rework) — no attachment-count rule is
// ever written twice.
// A new attachment is always a file THIS request just uploaded, and the
// multipart parser writes those into the OS temp directory. A tempPath that
// resolves anywhere else did not come from an upload — it came from a JSON
// body — and reading it would copy an arbitrary server-readable file into the
// public attachment directory and serve it. Checked before any read, on every
// path that accepts attachment instructions.
const assertUploadsCameFromThisRequest = attachments => {
    if (!Array.isArray(attachments) || attachments.length === 0) {
        return;
    }

    const uploadRoot = path.resolve(os.tmpdir());
    const invalidUpload = () =>
        Object.assign(new Error("Invalid attachment upload"), {
            statusCode: 400,
            code: "ATTACHMENT_INVALID_UPLOAD",
        });

    for (const attachment of attachments) {
        const tempPath = attachment?.tempPath;

        if (typeof tempPath !== "string" || tempPath === "") {
            throw invalidUpload();
        }

        const resolved = path.resolve(tempPath);

        if (
            resolved !== uploadRoot &&
            !resolved.startsWith(uploadRoot + path.sep)
        ) {
            throw invalidUpload();
        }
    }
};

const resolveAttachmentChangeSet = ({
    existingAttachments = [],
    attachmentInstructions,
    maxAttachments,
    limitErrorCode,
}) => {
    const keepAttachmentIds = Array.isArray(
        attachmentInstructions?.keepAttachmentIds
    )
        ? new Set(
              attachmentInstructions.keepAttachmentIds.map(id => String(id))
          )
        : null;
    const newAttachments = Array.isArray(
        attachmentInstructions?.newAttachments
    )
        ? attachmentInstructions.newAttachments
        : [];
    const keptAttachments = keepAttachmentIds
        ? existingAttachments.filter(attachment =>
              keepAttachmentIds.has(String(attachment.id))
          )
        : existingAttachments;
    const removedAttachments = keepAttachmentIds
        ? existingAttachments.filter(
              attachment =>
                  !keepAttachmentIds.has(String(attachment.id))
          )
        : [];

    if (keptAttachments.length + newAttachments.length > maxAttachments) {
        throw Object.assign(
            new Error(`Maximum ${maxAttachments} attachments are allowed`),
            { statusCode: 400, code: limitErrorCode }
        );
    }

    return { keptAttachments, removedAttachments, newAttachments };
};

// A removal deletes the row outright (no soft-delete), so without a comment
// line naming it, a removed attachment leaves no evidence it was ever there.
// Composed into whichever event's comment text the calling action already
// writes (APPROVE, REWORK) rather than a new event type.
const buildAttachmentRemovalNote = removedAttachments => {
    if (!Array.isArray(removedAttachments) || removedAttachments.length === 0) {
        return null;
    }

    const names = removedAttachments
        .map(attachment => attachment.file_name)
        .filter(Boolean);

    if (names.length === 0) {
        return null;
    }

    return `Removed attachment${names.length > 1 ? "s" : ""}: ${names.join(", ")}`;
};

const appendCommentNote = (comment, note) => {
    if (!note) {
        return comment ?? null;
    }

    const trimmedComment = String(comment ?? "").trim();
    return trimmedComment ? `${trimmedComment}\n${note}` : note;
};

// Normalizes the wire shape accepted for attachment instructions on an
// approve/rework action: either a bare array of new files (the create-path
// shape) or the fuller { keepAttachmentIds, newAttachments } object the
// resubmit path already uses. `null`/`undefined` means "no attachment
// changes were staged" and is left as-is so callers can skip the work.
const normalizeAttachmentInstructions = attachments => {
    if (Array.isArray(attachments)) {
        return { newAttachments: attachments };
    }

    if (
        attachments &&
        typeof attachments === "object" &&
        !Array.isArray(attachments)
    ) {
        return attachments;
    }

    return null;
};

// Applies a resolved single-request attachment change inside the caller's
// open transaction: deletes the removed rows, inserts the added ones. Physical
// file writes happen via persistSingleRequestAttachmentFiles, called by the
// caller so it can collect them into its own savedFiles cleanup list; physical
// deletes happen via deleteSingleRequestStoredFiles, called by the caller only
// AFTER commit succeeds (a rollback must leave the files on disk untouched).
const applySingleRequestAttachmentChange = async (
    client,
    {
        requestId,
        removedAttachments,
        newAttachments,
        requestNo,
        createdAt,
        uploadedBy = null,
    }
) => {
    if (removedAttachments.length > 0) {
        const removedAttachmentIds = removedAttachments.map(
            attachment => attachment.id
        );

        await client.query(
            `DELETE FROM mat_single_request_attachment
             WHERE request_id = $1 AND id = ANY($2)`,
            [requestId, removedAttachmentIds]
        );
    }

    for (const attachment of newAttachments) {
        await insertSingleRequestAttachment(
            client,
            requestId,
            requestNo,
            attachment,
            createdAt,
            uploadedBy
        );
    }
};

// --- Mass-request attachment helpers (mat_mass_request_attachment) --------
// Same shape as the single-request helpers above, keyed by item_id instead of
// request_id: on a mass request the attachment row belongs to the item, not
// the batch.

const MASS_REQUEST_MAX_ATTACHMENTS_PER_ITEM = 3;

// Scoped by the batch as well as the item. item_id alone would let a reviewer
// acting on one batch read and delete attachments belonging to another batch's
// items, since item ids are global and only the join says which batch owns one.
const getMassRequestItemAttachments = async (client, massRequestId, itemId) => {
    const result = await client.query(
        `SELECT a.id, a.file_name, a.file_path, a.file_type, a.uploaded_by
         FROM mat_mass_request_attachment a
         JOIN mat_mass_request_item i ON i.id = a.item_id
         WHERE a.item_id = $1 AND i.mass_request_id = $2
         ORDER BY a.id`,
        [itemId, massRequestId]
    );

    return result.rows;
};

const insertMassRequestAttachment = async (
    client,
    itemId,
    itemRequestNo,
    attachment,
    createdAt = new Date(),
    uploadedBy = null
) => {
    const newName =
        attachment.new_name ??
        attachment.newName ??
        (() => {
            throw Object.assign(new Error("Invalid mass request attachment upload"), { statusCode: 400, code: "MASS_REQUEST_ATTACHMENT_INVALID_UPLOAD" });
        })();
    const safeRelativePath = path.posix.join(
        MASS_REQUEST_ATTACHMENT_ROOT,
        formatAttachmentDateSegment(createdAt),
        String(itemRequestNo ?? itemId),
        path.basename(String(newName))
    );
    await client.query(
        `INSERT INTO mat_mass_request_attachment (
            item_id,
            file_name,
            file_path,
            file_type,
            uploaded_by,
            created_at
        ) VALUES ($1, $2, $3, $4, $5, NOW())`,
        [
            itemId,
            attachment.file_name ??
                attachment.originalName ??
                attachment.name ??
                null,
            safeRelativePath,
            attachment.file_type ??
                attachment.mimeType ??
                attachment.type ??
                null,
            uploadedBy,
        ]
    );
};

// Writes every attachment in a batch with one statement. The caller supplies
// file_path already resolved, and the rows come back ordered by id so they can
// be grouped onto their items in the order they were supplied. uploadedBy is
// per attachment because one batch can carry files from more than one person;
// leave it unset only where the uploader genuinely was not captured, since a
// null there reads as an attachment predating the column.
const insertMassRequestAttachmentsBatch = async (client, attachments = []) => {
    if (attachments.length < 1) {
        return [];
    }

    const result = await client.query(
        `INSERT INTO mat_mass_request_attachment (
            item_id,
            file_name,
            file_path,
            file_type,
            uploaded_by,
            created_at
        )
        SELECT t.item_id, t.file_name, t.file_path, t.file_type, t.uploaded_by, NOW()
        FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[])
            AS t(item_id, file_name, file_path, file_type, uploaded_by)
        RETURNING id, item_id, file_name, file_path, file_type, created_at`,
        [
            attachments.map(attachment => attachment.itemId),
            attachments.map(attachment => attachment.fileName),
            attachments.map(attachment => attachment.filePath),
            attachments.map(attachment => attachment.fileType),
            attachments.map(attachment => attachment.uploadedBy ?? null),
        ]
    );

    return [...result.rows].sort((a, b) => Number(a.id) - Number(b.id));
};

const persistMassRequestAttachmentFiles = (
    itemId,
    itemRequestNo,
    attachments,
    createdAt = new Date()
) => {
    const savedFiles = [];

    for (const attachment of attachments) {
        const newName = attachment.new_name ?? attachment.newName;
        if (!newName) {
            throw Object.assign(new Error("Invalid mass request attachment upload"), { statusCode: 400, code: "MASS_REQUEST_ATTACHMENT_INVALID_UPLOAD" });
        }
        const safeRelativePath = path.posix.join(
            MASS_REQUEST_ATTACHMENT_ROOT,
            formatAttachmentDateSegment(createdAt),
            String(itemRequestNo ?? itemId),
            path.basename(String(newName))
        );
        const finalPath = path.join(
            MASS_REQUEST_PUBLIC_DIRECTORY,
            safeRelativePath
        );
        const finalDir = path.dirname(finalPath);

        if (!fs.existsSync(finalDir)) {
            fs.mkdirSync(finalDir, { recursive: true });
        }

        const rawData = fs.readFileSync(attachment.tempPath);
        fs.writeFileSync(finalPath, rawData);
        savedFiles.push(finalPath);
    }
    return savedFiles;
};

const applyMassRequestAttachmentChange = async (
    client,
    {
        massRequestId,
        itemId,
        removedAttachments,
        newAttachments,
        itemRequestNo,
        createdAt,
        uploadedBy = null,
    }
) => {
    if (removedAttachments.length > 0) {
        const removedAttachmentIds = removedAttachments.map(
            attachment => attachment.id
        );

        // The batch is in the WHERE clause, not just the item: the ids being
        // deleted arrived in a request body, so the statement itself has to
        // prove they belong to the batch under approval.
        await client.query(
            `DELETE FROM mat_mass_request_attachment a
             USING mat_mass_request_item i
             WHERE a.item_id = i.id
               AND a.item_id = $1
               AND i.mass_request_id = $2
               AND a.id = ANY($3)`,
            [itemId, massRequestId, removedAttachmentIds]
        );
    }

    for (const attachment of newAttachments) {
        await insertMassRequestAttachment(
            client,
            itemId,
            itemRequestNo,
            attachment,
            createdAt,
            uploadedBy
        );
    }
};

// Applies a `{ id, attachments }[]` instruction list across a mass batch's
// items — one item's addition/removal/count-limit resolved independently of
// any other's, then applied and persisted. Shared by every mass reviewer
// action that carries attachment changes (approve, rework); an item missing
// `attachments` is left untouched.
const applyMassRequestItemAttachmentChanges = async (
    client,
    { massRequestId, items, uploadedBy = null }
) => {
    const savedFiles = [];
    const removedFilePaths = [];
    const attachmentRemovalNotesByItem = [];

    if (!Array.isArray(items)) {
        return { savedFiles, removedFilePaths, attachmentRemovalNotesByItem };
    }

    for (const item of items) {
        if (!item?.id) {
            continue;
        }

        const attachmentInstructions = normalizeAttachmentInstructions(
            item.attachments
        );

        if (!attachmentInstructions) {
            continue;
        }

        assertUploadsCameFromThisRequest(attachmentInstructions.newAttachments);

        // Ownership is established BEFORE anything is read or written. The item
        // id arrived in a request body and only this row proves it belongs to
        // the batch being approved; an id from another batch is refused rather
        // than acted on.
        const itemRequestNoResult = await client.query(
            `SELECT request_no
             FROM mat_mass_request_item
             WHERE id = $1 AND mass_request_id = $2`,
            [item.id, massRequestId]
        );

        if (itemRequestNoResult.rows.length === 0) {
            throw Object.assign(
                new Error("Item does not belong to this mass request"),
                {
                    statusCode: 400,
                    code: "MASS_REQUEST_ITEM_NOT_IN_BATCH",
                }
            );
        }

        const itemRequestNo =
            itemRequestNoResult.rows[0].request_no ?? item.id;

        const existingAttachments = await getMassRequestItemAttachments(
            client,
            massRequestId,
            item.id
        );
        const resolvedChange = resolveAttachmentChangeSet({
            existingAttachments,
            attachmentInstructions,
            maxAttachments: MASS_REQUEST_MAX_ATTACHMENTS_PER_ITEM,
            limitErrorCode: "MASS_REQUEST_ATTACHMENT_LIMIT_EXCEEDED",
        });
        const attachmentCreatedAt = new Date();

        await applyMassRequestAttachmentChange(client, {
            massRequestId,
            itemId: item.id,
            removedAttachments: resolvedChange.removedAttachments,
            newAttachments: resolvedChange.newAttachments,
            itemRequestNo,
            createdAt: attachmentCreatedAt,
            uploadedBy,
        });
        removedFilePaths.push(
            ...resolvedChange.removedAttachments.map(
                attachment => attachment.file_path
            )
        );
        savedFiles.push(
            ...persistMassRequestAttachmentFiles(
                item.id,
                itemRequestNo,
                resolvedChange.newAttachments,
                attachmentCreatedAt
            )
        );

        const itemNote = buildAttachmentRemovalNote(
            resolvedChange.removedAttachments
        );
        if (itemNote) {
            attachmentRemovalNotesByItem.push(
                `Item ${itemRequestNo}: ${itemNote}`
            );
        }
    }

    return { savedFiles, removedFilePaths, attachmentRemovalNotesByItem };
};

const prepareSingleRequestApprovalEditPatch = async ({
    snapshot = {},
    editedRequest = {},
    allowMaterialGroupChange = false,
    getSubGroupById,
    validateMaterialRequestTemplate,
} = {}) => {
    editedRequest = { ...editedRequest };
    const ticketType = normalizeSingleRequestTicketType(snapshot.ticket_type);
    const lockedMaterialCode = resolveSingleRequestMaterialCode(snapshot);
    const lockedChangeExtendReason = snapshot.change_extend_reason ?? null;
    let editableFields;
    if (ticketType === SINGLE_REQUEST_TICKET_TYPES.CHANGE) {
        editableFields = [
            "material_description",
            "base_uom",
            "template_payload",
            "change_extend_reason",
        ];
    } else if (ticketType === SINGLE_REQUEST_TICKET_TYPES.EXTEND) {
        editableFields = ["plant_code", "sloc_code", "change_extend_reason"];
    } else {
        editableFields = [
            "material_sub_group_id",
            "plant_code",
            "sloc_code",
            "material_description",
            "base_uom",
            "long_text_1",
            "long_text_2",
            "long_text_3",
            "template_payload",
        ];
        if (allowMaterialGroupChange) {
            editableFields.push("material_group_id");
        }
    }
    const editablePatch = editableFields.reduce(
        (patch, field) => {
            if (
                !editedRequest ||
                typeof editedRequest !== "object" ||
                !Object.prototype.hasOwnProperty.call(editedRequest, field)
            ) {
                return patch;
            }

            const nextValue = editedRequest[field] ?? null;
            const currentValue = snapshot[field] ?? null;

            const valueChanged =
                field === "template_payload"
                    ? JSON.stringify(currentValue) !== JSON.stringify(nextValue)
                    : currentValue !== nextValue;
            if (valueChanged) {
                patch[field] = nextValue;
            }

            return patch;
        },
        {}
    );

    let selectedMaterialGroupId = snapshot.material_group_id;
    let selectedMaterialGroupCode = snapshot.material_group_code;

    if (
        allowMaterialGroupChange &&
        Object.prototype.hasOwnProperty.call(editablePatch, "material_group_id")
    ) {
        const materialGroupId = Number.parseInt(
            editablePatch.material_group_id,
            10
        );

        if (!Number.isInteger(materialGroupId)) {
            throw Object.assign(new Error("Material group is required"), { statusCode: 400, code: "SINGLE_REQUEST_EDIT_INVALID_GROUP" });
        }

        selectedMaterialGroupId = materialGroupId;

        if (materialGroupId === Number(snapshot.material_group_id)) {
            selectedMaterialGroupCode = snapshot.material_group_code;
        } else {
            selectedMaterialGroupCode =
                String(editedRequest.material_group_code || "").trim() || null;
        }

        if (!selectedMaterialGroupCode) {
            throw Object.assign(new Error("Material group is required"), { statusCode: 400, code: "SINGLE_REQUEST_EDIT_GROUP_CODE_MISSING" });
        }

        editablePatch.material_group_id = materialGroupId;
    }

    if (Object.keys(editablePatch).length === 0) {
        return {};
    }

    if (ticketType === SINGLE_REQUEST_TICKET_TYPES.EXTEND) {
        if (
            lockedChangeExtendReason != null &&
            !Object.prototype.hasOwnProperty.call(
                editablePatch,
                "change_extend_reason"
            )
        ) {
            editablePatch.change_extend_reason = lockedChangeExtendReason;
            delete editablePatch.change_extend_reason;
        }
        if (
            lockedMaterialCode &&
            Object.prototype.hasOwnProperty.call(editedRequest, "material_code")
        ) {
            editablePatch.material_code = lockedMaterialCode;
            delete editablePatch.material_code;
        }
        return editablePatch;
    }

    if (
        Object.prototype.hasOwnProperty.call(
            editablePatch,
            "material_sub_group_id"
        )
    ) {
        const materialSubGroupId = Number.parseInt(
            editablePatch.material_sub_group_id,
            10
        );

        if (!Number.isInteger(materialSubGroupId)) {
            throw Object.assign(new Error("Sub material group is required"), { statusCode: 400, code: "SINGLE_REQUEST_EDIT_INVALID_SUBGROUP" });
        }

        const subgroup = await getSubGroupById(materialSubGroupId);

        if (!subgroup || subgroup.deleted_at) {
            throw Object.assign(new Error("Sub material group not found"), { statusCode: 404, code: "SINGLE_REQUEST_EDIT_SUBGROUP_NOT_FOUND" });
        }

        if (Number(subgroup.item_group_id) !== Number(selectedMaterialGroupId)) {
            throw Object.assign(new Error("Sub material group does not belong to the selected material group"), { statusCode: 400, code: "SINGLE_REQUEST_EDIT_SUBGROUP_GROUP_MISMATCH" });
        }

        editablePatch.material_sub_group_id = materialSubGroupId;
    }

    const needsTemplateValidation = [
        "material_description",
        "base_uom",
        "template_payload",
        ...(ticketType === SINGLE_REQUEST_TICKET_TYPES.CREATE
            ? ["plant_code", "sloc_code"]
            : []),
        "long_text_1",
        "long_text_2",
        "long_text_3",
        "material_group_id",
    ].some(field => Object.prototype.hasOwnProperty.call(editablePatch, field));

    if (!needsTemplateValidation) {
        return editablePatch;
    }

    const currentTemplatePayload = snapshot.template_payload || {};
    const currentRequestFields = {
        ...(currentTemplatePayload.requestFields || {}),
    };
    const mergedTemplatePayload = Object.prototype.hasOwnProperty.call(
        editablePatch,
        "template_payload"
    )
        ? editablePatch.template_payload || {}
        : currentTemplatePayload;
    const requestFields = {
        ...currentRequestFields,
        material_number:
            currentRequestFields.material_number ?? lockedMaterialCode,
        material_group:
            currentRequestFields.material_group ?? selectedMaterialGroupCode,
        material_description:
            editablePatch.material_description ?? snapshot.material_description,
        base_uom: editablePatch.base_uom ?? snapshot.base_uom,
        base_unit_of_measure: editablePatch.base_uom ?? snapshot.base_uom,
        moving_avg_price:
            (mergedTemplatePayload.requestFields || {}).moving_avg_price ??
            currentRequestFields.moving_avg_price,
        long_text_1: editablePatch.long_text_1 ?? snapshot.long_text_1,
        long_text_2: editablePatch.long_text_2 ?? snapshot.long_text_2,
        long_text_3: editablePatch.long_text_3 ?? snapshot.long_text_3,
        plant: editablePatch.plant_code ?? snapshot.plant_code,
        storage_location: editablePatch.sloc_code ?? snapshot.sloc_code,
    };
    const validation = await validateMaterialRequestTemplate({
        materialGroupCode: selectedMaterialGroupCode,
        requestFields,
        templateValues: mergedTemplatePayload.templateValues || {},
    });
    // For CHANGE tickets, suppress the false-positive "wajib diisi" error on a
    // mandatory template field that already has a value.
    const validationErrors = (validation.errors || []).filter(error => {
        const fieldKey = error.fieldKey ?? error.field_key;
        if (!fieldKey) {
            return false;
        }

        if (ticketType === SINGLE_REQUEST_TICKET_TYPES.CHANGE) {
            const matchingTemplateField = Array.isArray(
                validation.template?.fields
            )
                ? validation.template.fields.find(
                      field => (field?.fieldKey ?? field?.field_key) === fieldKey
                  )
                : null;
            const templateValues =
                validation.templateValues ||
                validation.normalizedTemplateValues ||
                {};
            const templateValue = templateValues[fieldKey];
            const hasTemplateValue =
                templateValue !== undefined &&
                templateValue !== null &&
                !(
                    typeof templateValue === "string" &&
                    templateValue.trim() === ""
                );
            const isMissingTemplateValueError =
                Boolean(matchingTemplateField?.isMandatory) &&
                !hasTemplateValue &&
                /wajib diisi/i.test(String(error.message || ""));

            if (isMissingTemplateValueError) {
                return false;
            }
        }

        return true;
    });

    if (validationErrors.length > 0) {
        const error = Object.assign(new Error("Material request validation failed"), { statusCode: 400, code: "SINGLE_REQUEST_EDIT_VALIDATION_FAILED" });
        error.errors = validationErrors;
        throw error;
    }

    const validationNormalizedRequestFields =
        validation.normalizedRequestFields || {};
    const normalizedRequestFields = {
        ...validationNormalizedRequestFields,
        material_description:
            requestFields.material_description ||
            validation.materialDescription ||
            validationNormalizedRequestFields.material_description,
        storage_location:
            requestFields.storage_location ||
            requestFields.storageLocation ||
            null,
        plant: requestFields.plant || null,
    };

    for (const fieldKey of ["long_text_1", "long_text_2", "long_text_3"]) {
        if (
            requestFields[fieldKey] !== undefined &&
            requestFields[fieldKey] !== null
        ) {
            normalizedRequestFields[fieldKey] = requestFields[fieldKey];
        }
    }

    if (
        requestFields.moving_avg_price !== undefined &&
        requestFields.moving_avg_price !== null
    ) {
        normalizedRequestFields.moving_avg_price =
            requestFields.moving_avg_price;
    }

    if (
        requestFields.base_unit_of_measure !== undefined &&
        requestFields.base_unit_of_measure !== null
    ) {
        normalizedRequestFields.base_unit_of_measure =
            requestFields.base_unit_of_measure;
    }

    if (
        requestFields.base_uom !== undefined &&
        requestFields.base_uom !== null &&
        normalizedRequestFields.base_unit_of_measure === undefined
    ) {
        normalizedRequestFields.base_unit_of_measure = requestFields.base_uom;
    }

    const normalizedBaseUom =
        normalizedRequestFields.base_unit_of_measure ??
        normalizedRequestFields.base_uom;

    if (
        !normalizedRequestFields.material_description ||
        !normalizedBaseUom
    ) {
        throw Object.assign(new Error("Material description and Base UoM are required"), { statusCode: 400, code: "SINGLE_REQUEST_EDIT_REQUIRED_FIELDS_MISSING" });
    }

    editablePatch.material_description =
        normalizedRequestFields.material_description;
    editablePatch.base_uom = normalizedBaseUom;

    if (Object.prototype.hasOwnProperty.call(editablePatch, "template_payload")) {
        editablePatch.template_payload = {
            ...mergedTemplatePayload,
            requestFields: normalizedRequestFields,
            templateValues:
                validation.normalizedTemplateValues ||
                mergedTemplatePayload.templateValues ||
                {},
        };
    }

    // Defense-in-depth: the four SAP description columns are 40 chars wide and
    // the approver UI already partitions per column (40 + 3×70), but the
    // server must not trust
    // the client — clamp here so a crafted/oversized value can never be
    // persisted past the column width and pushed to Oracle VMS_MATERIALDATA.
    // Clamp both the persisted columns (editablePatch) and the template_payload
    // copies (normalizedRequestFields, shared by reference into template_payload)
    // so the two can never disagree.
    for (const [fieldKey, maxLength] of [
        ["material_description", MAX_MATERIAL_DESCRIPTION_LENGTH],
        ["long_text_1", MAX_LONG_TEXT_COLUMN_LENGTH],
        ["long_text_2", MAX_LONG_TEXT_COLUMN_LENGTH],
        ["long_text_3", MAX_LONG_TEXT_COLUMN_LENGTH],
    ]) {
        if (typeof editablePatch[fieldKey] === "string") {
            editablePatch[fieldKey] = editablePatch[fieldKey].slice(
                0,
                maxLength
            );
        }
        if (typeof normalizedRequestFields[fieldKey] === "string") {
            normalizedRequestFields[fieldKey] = normalizedRequestFields[
                fieldKey
            ].slice(0, maxLength);
        }
    }

    return Object.entries(editablePatch).reduce((patch, [field, value]) => {
        const current = snapshot[field] ?? null;
        const next = value ?? null;
        const valueChanged =
            field === "template_payload"
                ? JSON.stringify(current) !== JSON.stringify(next)
                : current !== next;
        if (valueChanged) {
            patch[field] = value;
        }

        return patch;
    }, {});
};

const queryUsersWithPageAccessByIds = async (client, userIds) => {
    const uniqueUserIds = [...new Set(userIds.filter(Boolean))];

    if (uniqueUserIds.length === 0) {
        return {};
    }

    const result = await client.query(
        `SELECT
            mu.user_id,
            mu.fullname,
            mu.username,
            mu.email,
            mu.is_active,
            MIN(mpa.user_group_name) AS user_group_name,
            ARRAY_AGG(DISTINCT mpa.user_group_name)
                FILTER (WHERE mpa.user_group_name IS NOT NULL) AS group_names
        FROM ${MATERIAL_PEOPLE_SQL} mu
        LEFT JOIN mst_page_access mpa
            ON mpa.user_group_id = mu.user_group
        WHERE mu.user_id = ANY($1)
        GROUP BY
            mu.user_id,
            mu.fullname,
            mu.username,
            mu.email,
            mu.is_active`,
        [uniqueUserIds]
    );

    return result.rows.reduce((usersById, user) => {
        usersById[user.user_id] = user;
        return usersById;
    }, {});
};

const queryActiveMdmMaterialUsers = async client => {
    const result = await client.query(
        `SELECT
            mu.user_id,
            mu.fullname,
            mu.username,
            mu.email,
            mu.is_active,
            mpa.user_group_name,
            ARRAY[$1] AS group_names
        FROM ${MATERIAL_PEOPLE_SQL} mu
        JOIN mst_page_access mpa
            ON mpa.user_group_id = mu.user_group
        WHERE mpa.user_group_name = $1
            AND mu.is_active = true
        ORDER BY mu.user_id`,
        [MDM_MATERIAL_GROUP_NAME]
    );

    return result.rows;
};

const isActorMdmMaterialUser = async (client, actorUserId) => {
    if (!actorUserId) {
        return false;
    }
    const result = await client.query(
        `SELECT 1
         FROM ${MATERIAL_PEOPLE_SQL} mu
         JOIN mst_page_access mpa
           ON mpa.user_group_id = mu.user_group
         WHERE mu.user_id = $1
           AND mpa.user_group_name = $2
           AND mu.is_active = true`,
        [actorUserId, MDM_MATERIAL_GROUP_NAME]
    );
    return result.rowCount > 0;
};

// Materials menu entries whose access is decided per user, not per user group
// (mst_page_access). Keys are mst_page.page, the names the permission map and
// the sidebar use.
const MATERIAL_APPROVAL_PAGE = "My Approval";
const MATERIAL_ADMINISTRATOR_PAGE = "Administrator";

// An approver is someone in a requester's manual chain, or someone a request is
// still waiting on (a chain can be edited after requests were submitted with
// the old one frozen onto them).
const MATERIAL_APPROVER_ACCESS_QUERY = `SELECT
        EXISTS (
            SELECT 1 FROM mat_approvers_matrix_level
            WHERE approver_user_id = $1
        )
        OR EXISTS (
            SELECT 1 FROM mat_single_request_approval_step
            WHERE approver_user_id = $1
              AND COALESCE(status, 'WAITING') = 'WAITING'
        )
        OR EXISTS (
            SELECT 1 FROM mat_mass_request_item_approval_step
            WHERE approver_user_id = $1
              AND COALESCE(status, 'WAITING') = 'WAITING'
        ) AS is_approver`;

/**
 * Who may open My Approval and the Materials Administrator section.
 *
 * - Administrator: the ADMIN user and MATERIAL_ADMIN group members.
 * - My Approval: ADMIN, anyone assigned as an approver (see the query above),
 *   and Master Data (MDM_MATERIAL) users, who act on the final step of every
 *   request.
 *
 * Both come on top of the user group's page access, never instead of it.
 *
 * Runs on the pool, never on a caller's transaction: a failure here must not
 * abort a login. canApprove is null when it could not be decided, and the
 * user group's setting for My Approval then stands.
 */
const resolveMaterialMenuAccess = async ({ userId, username } = {}) => {
    // Fresh at login, so a user just added to (or removed from) MATERIAL_ADMIN
    // gets the right menu and API access straight away.
    await refreshMaterialAdminUsernames();
    if (isAdminMaterialApprover(username)) {
        return { isAdmin: true, canApprove: true };
    }
    if (!userId) {
        return { isAdmin: false, canApprove: false };
    }
    try {
        const { rows } = await pool.query(MATERIAL_APPROVER_ACCESS_QUERY, [
            userId,
        ]);
        if (rows[0]?.is_approver === true) {
            return { isAdmin: false, canApprove: true };
        }
        const isMdm = await isActorMdmMaterialUser(pool, userId);
        return { isAdmin: false, canApprove: isMdm };
    } catch (error) {
        console.error(
            `[MATERIAL-ACCESS] could not resolve approver access for ${userId}:`,
            error && error.message
        );
        return { isAdmin: false, canApprove: null };
    }
};

/**
 * Narrows a group permission map (page -> {create, read, update, delete}) with
 * resolveMaterialMenuAccess, in place. It only ever closes a page: the sidebar
 * is built from the group's readable pages (PageModel.showAll), so the group
 * still has to grant the page, and the per-user rule decides on top of that.
 */
const applyMaterialMenuAccess = (permission, { isAdmin, canApprove } = {}) => {
    const close = page => {
        if (permission[page]) {
            permission[page] = {
                create: false,
                read: false,
                update: false,
                delete: false,
            };
        }
    };
    if (isAdmin !== true) {
        close(MATERIAL_ADMINISTRATOR_PAGE);
    }
    if (canApprove === false) {
        close(MATERIAL_APPROVAL_PAGE);
    }
    return permission;
};

/**
 * The one DB-backed half of chain-replacement validation: every replacement
 * approver must be a real, ACTIVE mst_user.
 *
 * saveRequesterApproverChain (the administrator's whole-list save) checks shape
 * only and never touches mst_user, so an unchecked id there merely produces a
 * dead matrix row. Here the ids go straight onto a live request's step rows, so
 * a typo or a disabled account would strand the request on an approver who can
 * never log in — hence this extra round trip.
 *
 * One query for the whole list (ANY($1)), so cost does not grow with N.
 *
 * It also hands back each approver's e-mail. The EMAIL notification channel
 * needs exactly that address and this query has already paid for the mst_user
 * round trip inside the same locked transaction — resolving it again afterwards
 * would both cost a second query and read a row that could have changed.
 *
 * @returns {Promise<Map<string, string|null>>} user_id -> email (null when the
 *          account has no address on file)
 * @throws 400 `<PREFIX>_REWORK_APPROVER_INVALID` naming every offending id
 */
const assertActiveApproverUsersExist = async (
    client,
    approverIds = [],
    codePrefix = "SINGLE_REQUEST"
) => {
    const ids = [...new Set(approverIds.map(id => String(id)))];

    if (ids.length === 0) {
        return new Map();
    }

    const result = await client.query(
        `SELECT mu.user_id, mu.email
           FROM ${MATERIAL_PEOPLE_SQL} mu
          WHERE mu.user_id = ANY($1)
            AND mu.is_active = true`,
        [ids]
    );
    const activeEmails = new Map(
        result.rows.map(row => [String(row.user_id), row.email ?? null])
    );
    const invalidIds = ids.filter(id => !activeEmails.has(id));

    if (invalidIds.length > 0) {
        throw buildChainReplaceError(
            `Approver not found or inactive: ${invalidIds.join(", ")}`,
            `${codePrefix}_REWORK_APPROVER_INVALID`,
            {
                errors: invalidIds.map(id => ({
                    fieldKey: "newApprovers",
                    message: `Approver not found or inactive: ${id}`,
                })),
            }
        );
    }

    return activeEmails;
};

/**
 * The picked approver's display name for the rework mail greeting.
 *
 * Read-only and deliberately forgiving: the draft is a convenience, so an id
 * that names nobody (or an account with no fullname on file) simply leaves the
 * composer on its generic "Kepada Yth. Approver,". The real gate on the id is
 * assertActiveApproverUsersExist, which runs when the rework is submitted.
 *
 * ACTIVE-only for the same reason that check is: a disabled account is not an
 * approver, and putting its name on the mail would say otherwise.
 *
 * @param {object} client pg client
 * @param {string|number} [approverUserId] mst_user.user_id the dialog picked
 * @returns {Promise<string>} the fullname, or "" when there is none to use
 */
const loadReworkApproverFullname = async (client, approverUserId) => {
    const userId = String(approverUserId ?? "").trim();

    if (userId === "") {
        return "";
    }

    const result = await client.query(
        `SELECT mu.fullname
           FROM ${MATERIAL_PEOPLE_SQL} mu
          WHERE mu.user_id = $1
            AND mu.is_active = true`,
        [userId]
    );

    return String(result.rows[0]?.fullname ?? "").trim();
};

// =====================================================================
// Dynamic-approver step engine — shared SQL fragments.
// Each request/item exposes its step rows as a `approval_steps` jsonb
// array (ordered by level, snake-cased to match buildStepsPayload), and
// `active_step` jsonb (lowest-level row not yet APPROVED). JS layers map
// these through the approvalSteps helpers for payloads + visibility.
// =====================================================================

// LATERAL block (single request): aggregate this request's step rows.
// `<alias>` is the table alias for mat_single_request (e.g. `r`).
const buildSingleRequestStepLateral = (alias = "r") => `LEFT JOIN LATERAL (
                        SELECT
                            COALESCE(
                                jsonb_agg(
                                    jsonb_build_object(
                                        'level', s.level,
                                        'kind', s.kind,
                                        'approver_user_id', s.approver_user_id,
                                        'approver_name', COALESCE(sau.fullname, sau.username, s.approver_user_id),
                                        'approver_email', sau.email,
                                        'status', s.status,
                                        'claimed_at', s.claimed_at,
                                        'acted_at', s.acted_at,
                                        'remark', s.remark
                                    )
                                    ORDER BY s.level
                                ) FILTER (WHERE s.id IS NOT NULL),
                                '[]'::jsonb
                            ) AS approval_steps,
                            (
                                SELECT to_jsonb(active.*)
                                FROM (
                                    SELECT
                                        a.level,
                                        a.kind,
                                        a.approver_user_id,
                                        a.status
                                    FROM mat_single_request_approval_step a
                                    WHERE a.request_id = ${alias}.id
                                      AND UPPER(COALESCE(a.status, 'WAITING')) <> 'APPROVED'
                                    ORDER BY a.level
                                    LIMIT 1
                                ) active
                            ) AS active_step
                        FROM mat_single_request_approval_step s
                        LEFT JOIN ${MATERIAL_PEOPLE_SQL} sau ON sau.user_id = s.approver_user_id
                        WHERE s.request_id = ${alias}.id
                    ) step_rows ON TRUE`;

const SINGLE_REQUEST_STEP_SELECT_FIELDS = `COALESCE(step_rows.approval_steps, '[]'::jsonb) AS approval_steps,
                        step_rows.active_step`;

const SINGLE_REQUEST_REWORK_SELECT_FIELDS = `r.rework_stage,
                        r.rework_by_user_id,
                        TO_CHAR(r.rework_at, 'YYYY-MM-DD HH24:MI') AS rework_at,
                        rework_by.username AS rework_by_username,
                        r.rework_reason`;

const SINGLE_REQUEST_LEGACY_REWORK_SELECT_FIELDS = `NULL::varchar AS rework_stage,
                        NULL::varchar AS rework_by_user_id,
                        NULL::text AS rework_at,
                        NULL::varchar AS rework_by_username,
                        NULL::text AS rework_reason`;

// =====================================================================
// Rework e-mail — list/inbox approval indicator.
// A rework sent "via email" (chain replacement, notifyVia='EMAIL') stores
// the mail in mat_rework_email and every polled answer in
// mat_rework_email_reply. The list and inbox rows carry the counts the
// Status cell needs to say whether the mailed approver has answered, without
// opening the detail. Three and not one, because a request can be reworked by
// mail more than once and each mail is answered on its own: the sent count
// separates "no mail was ever sent" from "sent", and the count of sent mails
// with NO reply is what decides answered vs still waiting.
//
// Neither total works on its own. Replies are not one per mail — an approver
// who writes twice leaves two rows against one mail — so comparing the two
// totals reads a request with one answered and one ignored mail as fully
// answered, and a request whose single mail got two replies as unanswered.
// =====================================================================

// Scalar subquery, never a join: the count hangs off the row it belongs to
// and can therefore not multiply it (the single-request list is GROUP BY'd
// over attachments, and a joined reply row would fan both out). Counted
// through mat_rework_email, so a request that never had a mail sent — and a
// deployment whose mat_rework_email_reply is still empty — reads 0, not NULL.
//
// `kind`   the mat_rework_email.request_kind literal ('SINGLE' | 'MASS')
// `idExpr` the outer row's request id (r.id / m.id). For MASS that is
//          mat_mass_request.id, which is what reworkEmailSender stores, so the
//          count spans the whole batch's thread rather than one item.
const buildEmailReplyCountSql = (kind, idExpr) => `(
                            SELECT COUNT(rp.id)
                            FROM mat_rework_email e
                            JOIN mat_rework_email_reply rp ON rp.rework_email_id = e.id
                            WHERE e.request_kind = '${kind}'
                              AND e.request_id = ${idExpr}
                        )::int AS email_reply_count`;

// 20260807_rework_email_thread.sql is applied by hand. Until it lands the two
// tables do not exist, and Postgres rejects the whole statement at parse time —
// so the fallback drops the subquery for a constant instead, exactly as the
// pre-rework-column fallbacks below do. The payload field never disappears.
const EMAIL_REPLY_COUNT_ABSENT_SQL = `0::int AS email_reply_count`;

// Sibling scalar, same shape and same fallback: mails that actually left the
// mailbox. FAILED sends are excluded deliberately — nothing is waiting on a
// mail that never went out, and the request detail's thread section is where
// that failure is reported.
const buildEmailSentCountSql = (kind, idExpr) => `(
                            SELECT COUNT(e.id)
                            FROM mat_rework_email e
                            WHERE e.request_kind = '${kind}'
                              AND e.request_id = ${idExpr}
                              AND UPPER(COALESCE(e.send_status, '')) = 'SENT'
                        )::int AS email_sent_count`;

const EMAIL_SENT_COUNT_ABSENT_SQL = `0::int AS email_sent_count`;

// Sent mails nobody has written back to, counted per mail rather than by
// totalling replies: EXISTS asks each mail its own question, so a mail with
// three replies weighs the same as a mail with one, and a mail with none is
// still outstanding however many replies its siblings collected. A request with
// no sent mail lands on 0, the same as one whose mails are all answered — the
// sent count above is what tells those two apart.
const buildEmailUnansweredCountSql = (kind, idExpr) => `(
                            SELECT COUNT(e.id)
                            FROM mat_rework_email e
                            WHERE e.request_kind = '${kind}'
                              AND e.request_id = ${idExpr}
                              AND UPPER(COALESCE(e.send_status, '')) = 'SENT'
                              AND NOT EXISTS (
                                  SELECT 1
                                  FROM mat_rework_email_reply rp
                                  WHERE rp.rework_email_id = e.id
                              )
                        )::int AS email_unanswered_count`;

const EMAIL_UNANSWERED_COUNT_ABSENT_SQL = `0::int AS email_unanswered_count`;

const buildSingleRequestSelectFields = ({
    includeReworkFields = true,
    includeEmailReplyCount = true,
} = {}) => `r.id,
                          r.request_no AS ticket_number,
                          r.ticket_type,
                          ${SINGLE_REQUEST_MATERIAL_CODE_SQL} AS material_code,
                          r.final_code,
                          r.change_extend_reason,
                          r.material_group_id,
                          mig.code AS material_group_code,
                          mig.name AS material_group_name,
                          r.material_sub_group_id,
                        mis.code AS material_sub_group_code,
                        mis.name AS material_sub_group_name,
                        r.plant_code,
                        r.sloc_code,
                        r.material_description,
                        r.base_uom AS uom,
                        r.long_text_1,
                        r.long_text_2,
                        r.long_text_3,
                        r.template_payload,
                        r.status,
                        r.sap_push_status,
                        r.sap_error_msg,
                        TO_CHAR(r.sap_pushed_at, 'YYYY-MM-DD HH24:MI') AS sap_pushed_at,
                        r.created_by AS requester_user_id,
                        ${SINGLE_REQUEST_STEP_SELECT_FIELDS},
                          ${
                              includeReworkFields
                                  ? SINGLE_REQUEST_REWORK_SELECT_FIELDS
                                  : SINGLE_REQUEST_LEGACY_REWORK_SELECT_FIELDS
                          },
                          COALESCE(u.username, r.created_by) AS created_by,
                          u.fullname AS requester_fullname,
                          u.email AS requester_email,
                          ${
                              includeEmailReplyCount
                                  ? buildEmailSentCountSql("SINGLE", "r.id")
                                  : EMAIL_SENT_COUNT_ABSENT_SQL
                          },
                          ${
                              includeEmailReplyCount
                                  ? buildEmailUnansweredCountSql("SINGLE", "r.id")
                                  : EMAIL_UNANSWERED_COUNT_ABSENT_SQL
                          },
                          ${
                              includeEmailReplyCount
                                  ? buildEmailReplyCountSql("SINGLE", "r.id")
                                  : EMAIL_REPLY_COUNT_ABSENT_SQL
                          },
                          TO_CHAR(r.created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
                          r.assigned_to,
                        COALESCE(
                            jsonb_agg(
                                jsonb_build_object(
                                    'id', att.id,
                                    'file_name', att.file_name,
                                    'file_path', att.file_path,
                                    'file_type', att.file_type,
                                    'uploaded_by', att.uploaded_by
                                )
                                ORDER BY att.id
                            ) FILTER (WHERE att.id IS NOT NULL),
                            '[]'::jsonb
                        ) AS attachments`;

const SINGLE_REQUEST_GROUP_BY = `r.id,
                          mig.code,
                          mig.name,
                          mis.code,
                          mis.name,
                          u.username,
                          u.fullname,
                          u.email,
                          step_rows.approval_steps,
                          step_rows.active_step`;

const buildSingleRequestListQuery = (
    whereClause,
    { includeReworkFields = true, includeEmailReplyCount = true } = {}
) => `SELECT
                        ${buildSingleRequestSelectFields({ includeReworkFields, includeEmailReplyCount })}
                      FROM mat_single_request r
                      LEFT JOIN ${MATERIAL_PEOPLE_SQL} u ON u.user_id = r.created_by
                      ${buildSingleRequestStepLateral("r")}
                      ${
                          includeReworkFields
                              ? `LEFT JOIN ${MATERIAL_PEOPLE_SQL} rework_by ON rework_by.user_id = r.rework_by_user_id`
                              : ""
                      }
                      LEFT JOIN mat_item_group mig ON mig.id = r.material_group_id
                      LEFT JOIN mat_item_sub_group mis ON mis.id = r.material_sub_group_id
                      LEFT JOIN mat_single_request_attachment att ON att.request_id = r.id
                    WHERE ${whereClause}
                    GROUP BY
                        ${SINGLE_REQUEST_GROUP_BY}
                        ${includeReworkFields ? ",\n                          rework_by.username" : ""}
                    ORDER BY r.created_at DESC, r.id DESC`;

const buildSingleRequestApprovalInboxQuery = ({
    includeEditHistory = true,
    includeReworkFields = true,
    includeEmailReplyCount = true,
} = {}) => `SELECT
                        r.id,
                        r.request_no AS ticket_number,
                        r.ticket_type,
                        ${SINGLE_REQUEST_MATERIAL_CODE_SQL} AS material_code,
                        r.final_code,
                        r.change_extend_reason,
                        r.material_group_id,
                        mig.code AS material_group_code,
                        mig.name AS material_group_name,
                        r.material_sub_group_id,
                        mis.code AS material_sub_group_code,
                        mis.name AS material_sub_group_name,
                        r.plant_code,
                        r.sloc_code,
                        r.material_description,
                        r.base_uom AS uom,
                        r.long_text_1,
                        r.long_text_2,
                        r.long_text_3,
                        r.template_payload,
                        r.status,
                        r.sap_push_status,
                        r.sap_error_msg,
                        TO_CHAR(r.sap_pushed_at, 'YYYY-MM-DD HH24:MI') AS sap_pushed_at,
                        r.created_by AS requester_user_id,
                        COALESCE(u.username, r.created_by) AS created_by,
                        u.email AS requester_email,
                        ${
                            includeEmailReplyCount
                                ? buildEmailSentCountSql("SINGLE", "r.id")
                                : EMAIL_SENT_COUNT_ABSENT_SQL
                        },
                        ${
                            includeEmailReplyCount
                                ? buildEmailUnansweredCountSql("SINGLE", "r.id")
                                : EMAIL_UNANSWERED_COUNT_ABSENT_SQL
                        },
                        ${
                            includeEmailReplyCount
                                ? buildEmailReplyCountSql("SINGLE", "r.id")
                                : EMAIL_REPLY_COUNT_ABSENT_SQL
                        },
                        TO_CHAR(r.created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
                        r.assigned_to,
                        ${SINGLE_REQUEST_STEP_SELECT_FIELDS},
                          ${
                              includeReworkFields
                                  ? SINGLE_REQUEST_REWORK_SELECT_FIELDS
                                  : SINGLE_REQUEST_LEGACY_REWORK_SELECT_FIELDS
                          },
                          ${
                              includeEditHistory
                                  ? "COALESCE(edit_history_rows.edit_history, '[]'::jsonb) AS edit_history"
                                : "'[]'::jsonb AS edit_history"
                          },
                          COALESCE(attachment_rows.attachments, '[]'::jsonb) AS attachments
                      FROM mat_single_request r
                      LEFT JOIN mat_item_group mig ON mig.id = r.material_group_id
                      LEFT JOIN mat_item_sub_group mis ON mis.id = r.material_sub_group_id
                      LEFT JOIN ${MATERIAL_PEOPLE_SQL} u ON u.user_id = r.created_by
                      ${buildSingleRequestStepLateral("r")}
                      ${
                          includeReworkFields
                              ? `LEFT JOIN ${MATERIAL_PEOPLE_SQL} rework_by ON rework_by.user_id = r.rework_by_user_id`
                              : ""
                      }
                      ${
                        includeEditHistory
                            ? `LEFT JOIN LATERAL (
                        SELECT
                            jsonb_agg(
                                jsonb_build_object(
                                    'id', eh.id,
                                    'request_id', eh.request_id,
                                    'request_no', eh.request_no,
                                    'approval_stage', eh.approval_stage,
                                    'approved_by_user_id', eh.approved_by_user_id,
                                    'approved_by_username', COALESCE(au.username, eh.approved_by_user_id),
                                    'approve_remark', eh.approve_remark,
                                    'approved_at', eh.approved_at,
                                    'material_group_id', eh.material_group_id,
                                    'material_sub_group_id', eh.material_sub_group_id,
                                    'plant_code', eh.plant_code,
                                    'sloc_code', eh.sloc_code,
                                    'material_description', eh.material_description,
                                    'base_uom', eh.base_uom,
                                    'long_text_1', eh.long_text_1,
                                    'long_text_2', eh.long_text_2,
                                    'long_text_3', eh.long_text_3,
                                    'template_payload', eh.template_payload,
                                    'created_by', eh.created_by,
                                    'created_at', eh.created_at
                                )
                                ORDER BY eh.approved_at DESC
                            ) AS edit_history
                        FROM mat_single_request_edit_history eh
                        LEFT JOIN ${MATERIAL_PEOPLE_SQL} au ON au.user_id = eh.approved_by_user_id
                        WHERE eh.request_id = r.id
                    ) edit_history_rows ON TRUE`
                            : ""
                    }
                    LEFT JOIN LATERAL (
                        SELECT
                            COALESCE(
                                jsonb_agg(
                                    jsonb_build_object(
                                        'id', att.id,
                                        'file_name', att.file_name,
                                        'file_path', att.file_path,
                                        'file_type', att.file_type,
                                        'uploaded_by', att.uploaded_by
                                    )
                                    ORDER BY att.id
                                ) FILTER (WHERE att.id IS NOT NULL),
                                '[]'::jsonb
                            ) AS attachments
                        FROM mat_single_request_attachment att
                        WHERE att.request_id = r.id
                    ) attachment_rows ON TRUE
                    WHERE (
                        step_rows.active_step IS NOT NULL
                        OR UPPER(COALESCE(r.status, '')) IN ('DONE', 'REWORK', 'REJECT', 'REJECTED', 'CANCEL')
                    )
                    ORDER BY r.created_at DESC, r.id DESC`;

const GET_SINGLE_REQUEST_APPROVAL_INBOX_QUERY =
    buildSingleRequestApprovalInboxQuery();
const GET_SINGLE_REQUEST_APPROVAL_INBOX_LEGACY_QUERY =
    buildSingleRequestApprovalInboxQuery({ includeEditHistory: false });
const GET_SINGLE_REQUEST_LIST_PRE_REWORK_QUERY = buildSingleRequestListQuery(
    "r.created_by = $1",
    { includeReworkFields: false }
);
const GET_SINGLE_REQUEST_APPROVAL_INBOX_PRE_REWORK_QUERY =
    buildSingleRequestApprovalInboxQuery({ includeReworkFields: false });
// LATERAL block (mass request): aggregate the FIRST item's step rows (all
// items of a batch share the same plan) into `approval_steps` jsonb plus the
// `active_step` jsonb (lowest-level row not yet APPROVED). `m` is the alias for
// mat_mass_request. Exposes `first_item.id`/status/assigned_to alongside.
const MASS_REQUEST_FIRST_ITEM_STEP_LATERAL = `LEFT JOIN LATERAL (
    SELECT
        i.id AS first_item_id,
        i.material_description AS first_item_material_description,
        i.base_uom AS first_item_uom,
        i.status AS first_item_status,
        i.assigned_to AS first_item_assigned_to,
        COALESCE(
            (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'level', s.level,
                        'kind', s.kind,
                        'approver_user_id', s.approver_user_id,
                        'approver_name', COALESCE(sau.fullname, sau.username, s.approver_user_id),
                        'approver_email', sau.email,
                        'status', s.status,
                        'claimed_at', s.claimed_at,
                        'acted_at', s.acted_at,
                        'remark', s.remark
                    )
                    ORDER BY s.level
                )
                FROM mat_mass_request_item_approval_step s
                LEFT JOIN ${MATERIAL_PEOPLE_SQL} sau ON sau.user_id = s.approver_user_id
                WHERE s.item_id = i.id
            ),
            '[]'::jsonb
        ) AS approval_steps,
        (
            SELECT to_jsonb(active.*)
            FROM (
                SELECT a.level, a.kind, a.approver_user_id, a.status
                FROM mat_mass_request_item_approval_step a
                WHERE a.item_id = i.id
                  AND UPPER(COALESCE(a.status, 'WAITING')) <> 'APPROVED'
                ORDER BY a.level
                LIMIT 1
            ) active
        ) AS active_step
    FROM mat_mass_request_item i
    WHERE i.mass_request_id = m.id
    ORDER BY i.item_no ASC
    LIMIT 1
) first_item ON TRUE`;

// Every item's own state (status, assigned_to, step rows), so the JS side can
// pick the item a viewer should see the batch through and tell a batch whose
// items diverged at Master Data (see applyMassItemsStateToRow). `m` is the alias
// for mat_mass_request.
const MASS_REQUEST_ITEMS_STATE_LATERAL = `LEFT JOIN LATERAL (
    SELECT jsonb_agg(
        jsonb_build_object(
            'item_id', bi.id,
            'item_no', bi.item_no,
            'status', bi.status,
            'assigned_to', bi.assigned_to,
            'approval_steps', COALESCE(
                (
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'level', bs.level,
                            'kind', bs.kind,
                            'approver_user_id', bs.approver_user_id,
                            'approver_name', COALESCE(bau.fullname, bau.username, bs.approver_user_id),
                            'approver_email', bau.email,
                            'status', bs.status,
                            'claimed_at', bs.claimed_at,
                            'acted_at', bs.acted_at,
                            'remark', bs.remark
                        )
                        ORDER BY bs.level
                    )
                    FROM mat_mass_request_item_approval_step bs
                    LEFT JOIN ${MATERIAL_PEOPLE_SQL} bau ON bau.user_id = bs.approver_user_id
                    WHERE bs.item_id = bi.id
                ),
                '[]'::jsonb
            )
        )
        ORDER BY bi.item_no
    ) AS items_state
    FROM mat_mass_request_item bi
    WHERE bi.mass_request_id = m.id
) batch_items ON TRUE`;

// Scalar block (mass request): roll the per-ITEM sap_push_status up to one
// batch-level value, so the list/inbox rows can offer the SAP-error resubmit
// action the same way the single-request rows do off r.sap_push_status.
// Precedence is worst-first — one errored item makes the batch ERROR, and only
// an all-SYNCED batch reads SYNCED. `m` is the alias for mat_mass_request.
const MASS_REQUEST_SAP_PUSH_STATUS_SQL = `(
    SELECT CASE
        WHEN COUNT(*) FILTER (WHERE UPPER(COALESCE(si.sap_push_status, '')) = 'ERROR') > 0 THEN 'ERROR'
        WHEN COUNT(*) FILTER (WHERE UPPER(COALESCE(si.sap_push_status, '')) = 'PENDING') > 0 THEN 'PENDING'
        WHEN COUNT(*) FILTER (WHERE UPPER(COALESCE(si.sap_push_status, '')) = 'PUSHED') > 0 THEN 'PUSHED'
        WHEN COUNT(*) > 0
             AND COUNT(*) FILTER (WHERE UPPER(COALESCE(si.sap_push_status, '')) = 'SYNCED') = COUNT(*)
             THEN 'SYNCED'
        ELSE NULL
    END
    FROM mat_mass_request_item si
    WHERE si.mass_request_id = m.id
) AS sap_push_status`;

// Mass counterpart of the single-request scalars, keyed on the batch id
// (mat_mass_request.id) the rework mail was filed under, so one pair of counts
// covers the whole batch's thread rather than a single item.
const buildMassEmailCountsSql = includeEmailReplyCount =>
    includeEmailReplyCount
        ? `${buildEmailSentCountSql("MASS", "m.id")},
    ${buildEmailUnansweredCountSql("MASS", "m.id")},
    ${buildEmailReplyCountSql("MASS", "m.id")}`
        : `${EMAIL_SENT_COUNT_ABSENT_SQL},
    ${EMAIL_UNANSWERED_COUNT_ABSENT_SQL},
    ${EMAIL_REPLY_COUNT_ABSENT_SQL}`;

const buildMassRequestsByUserQuery = ({
    includeEmailReplyCount = true,
} = {}) => `SELECT
    m.id,
    m.mass_request_no,
    m.item_count,
    m.mass_request_reason,
    m.created_by,
    m.created_by_username,
    u.email AS requester_email,
    ${buildMassEmailCountsSql(includeEmailReplyCount)},
    TO_CHAR(m.created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
    first_item.first_item_material_description,
    first_item.first_item_uom AS first_item_uom,
    first_item.first_item_status,
    first_item.first_item_assigned_to,
    COALESCE(first_item.approval_steps, '[]'::jsonb) AS approval_steps,
    first_item.active_step,
    COALESCE(batch_items.items_state, '[]'::jsonb) AS items_state,
    ${MASS_REQUEST_SAP_PUSH_STATUS_SQL}
FROM mat_mass_request m
LEFT JOIN ${MATERIAL_PEOPLE_SQL} u ON u.user_id = m.created_by
${MASS_REQUEST_FIRST_ITEM_STEP_LATERAL}
${MASS_REQUEST_ITEMS_STATE_LATERAL}
WHERE m.created_by = $1
ORDER BY m.created_at DESC, m.id DESC`;

const buildMassRequestApprovalInboxQuery = ({
    includeEmailReplyCount = true,
} = {}) => `SELECT
    m.id,
    m.mass_request_no,
    m.item_count,
    m.mass_request_reason,
    m.created_by,
    m.created_by_username,
    u.email AS requester_email,
    ${buildMassEmailCountsSql(includeEmailReplyCount)},
    TO_CHAR(m.created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
    first_item.first_item_status,
    first_item.first_item_assigned_to,
    COALESCE(first_item.approval_steps, '[]'::jsonb) AS approval_steps,
    first_item.active_step,
    COALESCE(batch_items.items_state, '[]'::jsonb) AS items_state,
    ${MASS_REQUEST_SAP_PUSH_STATUS_SQL}
FROM mat_mass_request m
LEFT JOIN ${MATERIAL_PEOPLE_SQL} u ON u.user_id = m.created_by
${MASS_REQUEST_FIRST_ITEM_STEP_LATERAL}
${MASS_REQUEST_ITEMS_STATE_LATERAL}
WHERE (
    first_item.active_step IS NOT NULL
    OR UPPER(COALESCE(first_item.first_item_status, '')) IN ('DONE', 'REWORK', 'REJECT', 'REJECTED', 'CANCEL')
)
ORDER BY m.created_at DESC, m.id DESC`;

const GET_MASS_REQUESTS_BY_USER_QUERY = buildMassRequestsByUserQuery();

const GET_MASS_REQUEST_APPROVAL_INBOX_QUERY =
    buildMassRequestApprovalInboxQuery();

const isMissingSingleRequestEditHistoryTableError = error =>
    error?.code === "42P01" &&
    /mat_single_request_edit_history/i.test(String(error?.message || ""));

const isMissingSingleRequestReworkColumnsError = error =>
    error?.code === "42703" &&
    /rework_(stage|by_user_id|at|reason)/i.test(String(error?.message || ""));

// 20260807_rework_email_thread.sql is applied by hand. Until it lands, the
// thread read degrades to "no thread" instead of 500-ing the request detail.
const isMissingReworkEmailTableError = error =>
    error?.code === "42P01" &&
    /mat_rework_email/i.test(String(error?.message || ""));

const runSingleRequestListQuery = async (client, whereClause, params = []) => {
    let includeReworkFields = true;
    let includeEmailReplyCount = true;

    while (true) {
        try {
            return await client.query(
                buildSingleRequestListQuery(whereClause, {
                    includeReworkFields,
                    includeEmailReplyCount,
                }),
                params
            );
        } catch (error) {
            if (
                includeReworkFields &&
                isMissingSingleRequestReworkColumnsError(error)
            ) {
                includeReworkFields = false;
                continue;
            }

            if (includeEmailReplyCount && isMissingReworkEmailTableError(error)) {
                includeEmailReplyCount = false;
                continue;
            }

            throw error;
        }
    }
};

const runSingleRequestApprovalInboxQuery = async client => {
    let includeEditHistory = true;
    let includeReworkFields = true;
    let includeEmailReplyCount = true;

    while (true) {
        try {
            return await client.query(
                buildSingleRequestApprovalInboxQuery({
                    includeEditHistory,
                    includeReworkFields,
                    includeEmailReplyCount,
                })
            );
        } catch (error) {
            if (
                includeEditHistory &&
                isMissingSingleRequestEditHistoryTableError(error)
            ) {
                includeEditHistory = false;
                continue;
            }

            if (
                includeReworkFields &&
                isMissingSingleRequestReworkColumnsError(error)
            ) {
                includeReworkFields = false;
                continue;
            }

            if (includeEmailReplyCount && isMissingReworkEmailTableError(error)) {
                includeEmailReplyCount = false;
                continue;
            }

            throw error;
        }
    }
};

// Mass counterparts of the two runners above. Their only degradation is the
// reply scalar — everything else the mass queries read has been there since
// the batch tables themselves.
const runMassRequestQuery = async (client, buildQuery, params = []) => {
    let includeEmailReplyCount = true;

    while (true) {
        try {
            return await client.query(
                buildQuery({ includeEmailReplyCount }),
                params
            );
        } catch (error) {
            if (includeEmailReplyCount && isMissingReworkEmailTableError(error)) {
                includeEmailReplyCount = false;
                continue;
            }

            throw error;
        }
    }
};

const runMassRequestsByUserQuery = async (client, createdBy) =>
    await runMassRequestQuery(client, buildMassRequestsByUserQuery, [createdBy]);

const runMassRequestApprovalInboxQuery = async client =>
    await runMassRequestQuery(client, buildMassRequestApprovalInboxQuery);

// =====================================================================
// Dynamic-approver step engine — request-object payload + visibility (JS).
// SQL returns each request/item's raw step rows as `approval_steps` jsonb
// (and `active_step` jsonb). These helpers spread the public step payload
// onto each row and apply non-admin inbox visibility through the shared
// approvalSteps helpers, so single + mass stay in lockstep.
// =====================================================================

// Normalize the jsonb-aggregated steps (already snake-cased) into the row
// shape buildStepsPayload/resolveActiveStep expect.
const normalizeRowApprovalSteps = row => {
    const raw = row && row.approval_steps;
    if (Array.isArray(raw)) return raw;
    if (typeof raw === "string") {
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch (error) {
            return [];
        }
    }
    return [];
};

// Spread the public step payload (approvalSteps, currentStage*, isFinalStage,
// totalStages, assignedTo) onto a request/item row. assigned_to follows the
// active step label, falling back to the header value when terminal.
const attachStepPayloadToRow = row => {
    if (!row || typeof row !== "object") return row;
    const steps = normalizeRowApprovalSteps(row);
    const payload = buildStepsPayload(steps);
    row.approvalSteps = payload.approvalSteps;
    row.currentStageLevel = payload.currentStageLevel;
    row.currentStageLabel = payload.currentStageLabel;
    row.currentStageKind = payload.currentStageKind;
    row.isFinalStage = payload.isFinalStage;
    row.totalStages = payload.totalStages;
    row.assignedTo = payload.assignedTo ?? row.assigned_to ?? null;
    return row;
};

const actorMatchesStep = (step, actorUserId) => {
    const approverUserId =
        step == null ? null : step.approver_user_id ?? step.approverUserId ?? null;
    return (
        approverUserId != null &&
        actorUserId != null &&
        String(approverUserId) === String(actorUserId)
    );
};

// Non-admin inbox visibility over step rows:
//   already acted on any step (any status) => always visible, so e.g.
//                                              Approval 1 doesn't lose sight
//                                              of a request just because it
//                                              moved on to Approval 2/MDM;
//   otherwise, in-flight (active step exists) => canActorActOnStep on the
//                                                 active step (it's currently
//                                                 their turn);
//   otherwise                                  => not visible.
const isStepRowVisibleForActor = (
    steps,
    { actorUserId, actorUsername, actorIsMdmMaterial }
) => {
    if (isAdminMaterialApprover(actorUsername)) {
        return true;
    }

    if (
        (Array.isArray(steps) ? steps : []).some(step =>
            actorMatchesStep(step, actorUserId)
        )
    ) {
        return true;
    }

    const activeStep = resolveActiveStep(steps);

    if (activeStep) {
        return canActorActOnStep(activeStep, {
            actorUserId,
            actorUsername,
            actorIsMdmMaterial,
        });
    }

    return false;
};

// Inbox scope: an opt-in widening of the visibility filter above, requested per
// call. Anything absent or unrecognized reads as DEFAULT, so a caller that sends
// nothing keeps exactly the response it has today.
const INBOX_SCOPES = {
    DEFAULT: "DEFAULT",
    MDM_ALL: "MDM_ALL",
};

// Wire value of the widened scope (`?scope=mdmAll` on the approval-inbox routes).
const INBOX_SCOPE_MDM_ALL_PARAM = "mdmAll";

const normalizeInboxScope = value =>
    String(value ?? "").trim().toLowerCase() ===
    INBOX_SCOPE_MDM_ALL_PARAM.toLowerCase()
        ? INBOX_SCOPES.MDM_ALL
        : INBOX_SCOPES.DEFAULT;

// MDM_ALL companion to isStepRowVisibleForActor: every request a Master Data
// user has ever grabbed. This is the exact generalization of the "already acted
// on any step (any status) => always visible" rule above, widened from "me" to
// "any Master Data user".
//
// Neither the step's status nor which step is currently active is consulted, on
// purpose. A grab is never released, so the Master Data user who took a request
// still holds it while the request sits in REWORK with the requester (grabber
// kept, status flipped to REWORK), after a REJECT, and after the final APPROVED
// that completes it. Keying off the active step would drop completed requests
// entirely — their MDM step is APPROVED, so resolveActiveStep returns null —
// and would keep REWORK only by accident.
//
// On an MDM step a non-null approver_user_id can only mean a grab:
// claimMdmSingleRequestStep is its only writer, and nothing auto-assigns the
// step (see the note on the approve advance step).
//
// Unioned with the normal predicate rather than replacing it, so the widened
// result is always a superset — rows the actor grabbed themselves already pass
// the normal path. MANUAL steps are excluded: the Approval 1/2 queues stay
// private. Visibility only — canActorActOnStep is deliberately untouched, so
// approve / rework / reject / claim on somebody else's grabbed row still 403s.
const hasGrabbedMdmStep = steps =>
    (Array.isArray(steps) ? steps : []).some(
        step =>
            stepKindOf(step) === STEP_KINDS.MDM &&
            stepApproverUserId(step) != null
    );

// Spread the step payload onto every row and (for non-admins) filter by
// per-step visibility. Always returns the payload-enriched rows.
// The single-request insert. Approvals are not columns here: the approver chain
// is written as mat_single_request_approval_step rows right after this insert.
// Exported through __private so tests assert the SQL that actually runs.
const CREATE_SINGLE_REQUEST_INSERT_QUERY = `INSERT INTO mat_single_request (
                            id,
                            request_no,
                            ticket_type,
                            change_extend_reason,
                            material_group_id,
                            material_sub_group_id,
                            plant_code,
                            sloc_code,
                            material_description,
                            base_uom,
                            long_text_1,
                            long_text_2,
                            long_text_3,
                            template_payload,
                            status,
                            assigned_to,
                            created_by,
                            created_at,
                            updated_at
                        ) VALUES (
                            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'Submit', $15, $16, NOW(), NOW()
                        )
                        RETURNING id, request_no, ticket_type, change_extend_reason, material_description, base_uom, status, assigned_to, created_by, created_at`;

const applyStepInboxVisibility = (
    rows = [],
    { actorUserId, actorUsername, actorIsMdmMaterial, scope } = {}
) => {
    const isAdmin = isAdminMaterialApprover(actorUsername);
    // Authorization for the widened scope is decided here, off the DB-backed
    // actorIsMdmMaterial flag the caller resolved — never off a client-supplied
    // one. A non-Master-Data caller asking for MDM_ALL just gets its normal list.
    const includeGrabbedMdmRows =
        normalizeInboxScope(scope) === INBOX_SCOPES.MDM_ALL &&
        Boolean(actorIsMdmMaterial);

    return rows
        .map(row => {
            const steps = normalizeRowApprovalSteps(row);
            attachStepPayloadToRow(row);
            return { row, steps };
        })
        .filter(
            ({ steps }) =>
                isAdmin ||
                isStepRowVisibleForActor(steps, {
                    actorUserId,
                    actorUsername,
                    actorIsMdmMaterial,
                }) ||
                (includeGrabbedMdmRows && hasGrabbedMdmStep(steps))
        )
        .map(({ row }) => row);
};

// =====================================================================
// Mass batch rows: per-item state -> one list/inbox row per batch.
// =====================================================================
// Master Data decides each item on its own, so a batch's items can sit in
// different places. A list row still shows one status / stage / assignee, so it
// is read through one representative item — the one that needs the viewer — and
// carries a batch-level summary next to it.

const MASS_BATCH_STATUS_PARTIAL = "Partial";

const normalizeMassItemsState = row => {
    let raw = row?.items_state;

    if (typeof raw === "string") {
        try {
            raw = JSON.parse(raw);
        } catch (error) {
            raw = [];
        }
    }

    return (Array.isArray(raw) ? raw : []).map(item => {
        const steps = sortSteps(normalizeRowApprovalSteps(item));
        return { ...item, steps, activeStep: resolveActiveStep(steps) };
    });
};

// The item a viewer sees the batch through: the first one that needs THEM (for
// an approver, an item whose active step is theirs to act on; for the
// requester, one back in Rework), else the first still in flight, else the
// first in Rework, else the first item.
const pickMassRepresentativeItem = (items, needsViewer = () => false) =>
    items.find(item => needsViewer(item)) ??
    items.find(isMassItemInFlight) ??
    items.find(
        item => normalizeMassItemStatus(item.status) === MASS_ITEM_STATUS.REWORK
    ) ??
    items[0] ??
    null;

const summarizeMassItemStatuses = items => {
    const counts = {};

    for (const item of items) {
        const key = normalizeMassItemStatus(item.status) || MASS_ITEM_STATUS.SUBMIT;
        counts[key] = (counts[key] || 0) + 1;
    }

    return counts;
};

// Overlay the representative item's state on the row's first_item_* /
// approval_steps / active_step fields (the names every consumer already reads)
// and add the batch summary: batch_status ("Partial" once the items' statuses
// differ, else their shared status) and item_status_counts. items_state itself
// is dropped — the dialog loads the items on its own.
const applyMassItemsStateToRow = (row, items, representative) => {
    if (representative) {
        const active = representative.activeStep;
        row.first_item_status = representative.status;
        row.first_item_assigned_to = representative.assigned_to;
        row.approval_steps = representative.steps;
        row.active_step = active
            ? {
                  level: active.level,
                  kind: active.kind,
                  approver_user_id: stepApproverUserId(active),
                  status: active.status ?? null,
              }
            : null;
    }

    const statuses = new Set(
        items.map(item => normalizeMassItemStatus(item.status))
    );
    row.batch_status =
        statuses.size > 1
            ? MASS_BATCH_STATUS_PARTIAL
            : row.first_item_status ?? null;
    row.item_status_counts = summarizeMassItemStatuses(items);
    delete row.items_state;

    return row;
};

// My Approval, mass tab: applyStepInboxVisibility per ITEM — a batch is
// visible when any of its items is (an approver re-climbing a replaced chain
// for two items must see the batch while the rest waits at Master Data) — and
// read through the first item that is the actor's turn.
const applyMassStepInboxVisibility = (
    rows = [],
    { actorUserId, actorUsername, actorIsMdmMaterial, scope } = {}
) => {
    const actor = { actorUserId, actorUsername, actorIsMdmMaterial };
    const isAdmin = isAdminMaterialApprover(actorUsername);
    const includeGrabbedMdmRows =
        normalizeInboxScope(scope) === INBOX_SCOPES.MDM_ALL &&
        Boolean(actorIsMdmMaterial);

    return rows
        .map(row => {
            const items = normalizeMassItemsState(row);
            const itemSteps =
                items.length > 0
                    ? items.map(item => item.steps)
                    : [normalizeRowApprovalSteps(row)];

            applyMassItemsStateToRow(
                row,
                items,
                pickMassRepresentativeItem(
                    items,
                    item =>
                        isMassItemInFlight(item) &&
                        canActorActOnStep(item.activeStep, actor)
                )
            );
            attachStepPayloadToRow(row);
            return { row, itemSteps };
        })
        .filter(
            ({ itemSteps }) =>
                isAdmin ||
                itemSteps.some(
                    steps =>
                        isStepRowVisibleForActor(steps, actor) ||
                        (includeGrabbedMdmRows && hasGrabbedMdmStep(steps))
                )
        )
        .map(({ row }) => row);
};

// My Request, mass tab: the requester's own batches, read through the first
// item back with them in Rework.
const applyMassRequesterView = row => {
    const items = normalizeMassItemsState(row);

    applyMassItemsStateToRow(
        row,
        items,
        pickMassRepresentativeItem(
            items,
            item =>
                normalizeMassItemStatus(item.status) === MASS_ITEM_STATUS.REWORK
        )
    );

    return attachStepPayloadToRow(row);
};

// Dynamic-approver masters: one row per requester with their ordered MANUAL
// approver chain (mat_approvers_matrix_level) aggregated as manual_approvers.
// The MDM (Master Data) stage is appended at runtime and never stored here.
const GET_ADMINISTRATOR_APPROVER_MASTERS_QUERY = `SELECT
        u.user_id AS requester_user_id,
        u.username AS requester_username,
        u.fullname AS requester_fullname,
        u.email AS requester_email,
        COALESCE(levels.manual_approvers, '[]'::jsonb) AS manual_approvers
    FROM ${MATERIAL_PEOPLE_SQL} u
    LEFT JOIN LATERAL (
        SELECT jsonb_agg(
            jsonb_build_object(
                'level', l.level,
                'approver_user_id', l.approver_user_id,
                'approver_name', COALESCE(au.fullname, au.username, l.approver_user_id),
                'approver_username', au.username,
                'approver_email', au.email
            )
            ORDER BY l.level
        ) AS manual_approvers
        FROM mat_approvers_matrix_level l
        LEFT JOIN ${MATERIAL_PEOPLE_SQL} au ON au.user_id = l.approver_user_id
        WHERE l.requester_user_id = u.user_id
    ) levels ON TRUE`;


// ===========================================================================
// IN-SCOPE REQUEST METHODS (moved verbatim from models/MaterialModel.js, M5).
// Single + mass material-request DB operations. Grouped in one object so the
// 4 former Material.X sibling calls resolve to module.exports.X.
// ===========================================================================

const MaterialRequests = {
    // The mass grid's master-data check (plant, sloc, material group, UoM, PO
    // text width) for the create/validate endpoints. Returns
    // { errors: [{ rowIndex, fieldKey, message }], rows } where rows carry
    // plant / sloc / UoM in the master's spelling.
    validateMassGridRows: rows => validateMassGridRows(pool, rows),

    getMaterialGroupByCode: async materialGroupCode => {
        try {
            return await DBClientWrapper(async client => {
                const result = await client.query(
                    `SELECT id, code, name
                     FROM mat_item_group
                     WHERE code = $1
                       AND deleted_at IS NULL`,
                    [materialGroupCode]
                );

                return result.rows[0] || null;
            });
        } catch (error) {
            console.error("Error fetching material group by code:", error);
            throw error;
        }
    },

    // Get group by ID (for validation)
    getGroupById: async groupId => {
        try {
            return await DBClientWrapper(async client => {
                const res = await client.query(
                    "SELECT id, code, name, deleted_at FROM mat_item_group WHERE id = $1",
                    [groupId]
                );
                return res.rows[0] || null;
            });
        } catch (error) {
            console.error("Error fetching group by ID:", error);
            throw error;
        }
    },

    // Get subgroup by ID (for validation)
    getSubGroupById: async subGroupId => {
        try {
            return await DBClientWrapper(async client => {
                const res = await client.query(
                    `SELECT
                        mis.id,
                        mis.code AS subgroup_code,
                        mis.deleted_at,
                        mis.item_group_id,
                        mig.code AS group_code
                    FROM mat_item_sub_group mis
                    JOIN mat_item_group mig ON mig.id = mis.item_group_id
                    WHERE mis.id = $1`,
                    [subGroupId]
                );
                return res.rows[0] || null;
            });
        } catch (error) {
            console.error("Error fetching subgroup by ID:", error);
            throw error;
        }
    },

    getLocationAndPlant: async () => {
        try {
            // Plant & storage-location options come from MDM master data
            // (mst_plant / mst_storage_location), which carry the descriptions.
            // plant_code + storage_location are what the UI binds to; plant_id /
            // warehouse_id are kept for backward compatibility with the response shape.
            const query = `
            SELECT
                sl.id          AS warehouse_id,
                sl.sloc_code   AS storage_location,
                p.id           AS plant_id,
                p.plant_code   AS plant_code,
                p.description  AS plant_description,
                p.company_code AS company_code,
                so.sales_org_code        AS sales_org_code,
                so.sales_org_description AS sales_org_description,
                sl.description AS sloc_description
            FROM public.mst_plant p
            LEFT JOIN public.mst_storage_location sl ON sl.plant_code = p.plant_code
            LEFT JOIN public.mst_sales_org so ON so.company_code = p.company_code
            ORDER BY p.plant_code, sl.sloc_code
        `;
            const result = await pool.query(query);
            return result.rows;
        } catch (error) {
            console.error("Error in MaterialModel:", error);
            throw error;
        }
    },

    getMaterialTypes: async () => {
        try {
            // Mengambil Material Type dari item group
            const query = `SELECT id, code, name FROM mat_item_group WHERE deleted_at IS NULL`;
            const result = await pool.query(query);
            return result.rows;
        } catch (error) {
            console.error("Error fetching material types:", error);
            throw error;
        }
    },

    getUomMaster: async () => {
        try {
            const query = `SELECT uom_code, description FROM public.mst_uom ORDER BY uom_code`;
            const result = await pool.query(query);
            return result.rows;
        } catch (error) {
            console.error("Error in MaterialModel.getUomMaster:", error);
            throw error;
        }
    },

    getPlantMaster: async () => {
        try {
            const query = `SELECT plant_code, description, name2, city FROM public.mst_plant ORDER BY plant_code`;
            const result = await pool.query(query);
            return result.rows;
        } catch (error) {
            console.error("Error in MaterialModel.getPlantMaster:", error);
            throw error;
        }
    },

    getStorageLocationMaster: async () => {
        try {
            const query = `SELECT company_code, plant_code, sloc_code, description FROM public.mst_storage_location ORDER BY plant_code, sloc_code`;
            const result = await pool.query(query);
            return result.rows;
        } catch (error) {
            console.error("Error in MaterialModel.getStorageLocationMaster:", error);
            throw error;
        }
    },

    // Per-request approver retarget (ADMIN). In the step model the approver for
    // each MANUAL stage lives on that stage's step row, so this best-effort
    // updates the matching manual step's approver_user_id while it is still
    // WAITING. approval1UserId -> manual level 1, approval2UserId -> level 2.
    assignSingleRequestApproversByAdmin: async (payload = {}) => {
        const { requestId, actorUsername } = payload;

        try {
            if (!isAdminMaterialApprover(actorUsername)) {
                throw Object.assign(new Error("Forbidden: single request approver assignment is only available for ADMIN"), { statusCode: 403, code: "SINGLE_REQUEST_APPROVER_ASSIGNMENT_FORBIDDEN" });
            }

            // Map the controller payload to manual step levels (best-effort).
            const levelAssignments = [];
            if (
                Object.prototype.hasOwnProperty.call(payload, "approval1UserId")
            ) {
                levelAssignments.push({
                    level: 1,
                    approverUserId: payload.approval1UserId ?? null,
                });
            }
            if (
                Object.prototype.hasOwnProperty.call(payload, "approval2UserId")
            ) {
                levelAssignments.push({
                    level: 2,
                    approverUserId: payload.approval2UserId ?? null,
                });
            }

            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    const snapshot =
                        await getLockedSingleRequestApprovalSnapshot(
                            client,
                            requestId
                        );

                    if (snapshot.status !== "Submit") {
                        throw Object.assign(new Error("Single request approvers can only be assigned while status is Submit"), { statusCode: 409, code: "SINGLE_REQUEST_APPROVER_ASSIGNMENT_STATUS_CONFLICT" });
                    }

                    const steps = await loadSingleRequestSteps(
                        client,
                        requestId,
                        { forUpdate: true }
                    );

                    for (const { level, approverUserId } of levelAssignments) {
                        const step = steps.find(
                            candidate =>
                                Number(candidate.level) === Number(level) &&
                                candidate.kind === STEP_KINDS.MANUAL
                        );

                        // Only retarget a manual stage that has not yet acted.
                        if (
                            !step ||
                            normalizeStepStatus(step.status) !== "WAITING"
                        ) {
                            continue;
                        }

                        await updateSingleRequestStepRow(client, step.id, {
                            approver_user_id: approverUserId,
                        });
                    }

                    const refreshedSteps = await loadSingleRequestSteps(
                        client,
                        requestId
                    );

                    await client.query("COMMIT");

                    return {
                        request_id: Number(requestId),
                        ...buildStepsPayload(refreshedSteps),
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            console.error(
                "Error assigning single request approvers by admin:",
                error
            );
            throw error;
        }
    },

    // MDM grab (single request): an active MDM_MATERIAL user atomically claims
    // the open Master Data step. Single-winner via approver_user_id IS NULL.
    claimSingleRequestMdmStepByUser: async ({
        requestId,
        actorUserId,
        actorUsername,
    }) => {
        try {
            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    const actorIsMdmMaterial = await isActorMdmMaterialUser(
                        client,
                        actorUserId
                    );

                    if (!actorIsMdmMaterial) {
                        throw Object.assign(new Error("Forbidden: only an active MDM_MATERIAL user can claim the Master Data step"), { statusCode: 403, code: "SINGLE_REQUEST_MDM_CLAIM_FORBIDDEN" });
                    }

                    const steps = await loadSingleRequestSteps(
                        client,
                        requestId,
                        { forUpdate: true }
                    );
                    const activeStep = resolveActiveStep(steps);

                    if (!activeStep || activeStep.kind !== STEP_KINDS.MDM) {
                        throw Object.assign(new Error("Master Data step is not currently open for this request"), { statusCode: 409, code: "SINGLE_REQUEST_MDM_STEP_NOT_ACTIVE" });
                    }

                    if (hasActorApprovedEarlierStep(steps, activeStep, actorUserId)) {
                        throw Object.assign(new Error("Forbidden: you already acted as an approver on this request and cannot claim its Master Data step"), { statusCode: 403, code: "SINGLE_REQUEST_MDM_CLAIM_PRIOR_APPROVER" });
                    }

                    const won = await claimMdmSingleRequestStep(
                        client,
                        activeStep.id,
                        actorUserId
                    );

                    if (!won) {
                        throw Object.assign(new Error("Master Data step has already been claimed"), { statusCode: 409, code: "ALREADY_CLAIMED" });
                    }

                    const refreshedSteps = await loadSingleRequestSteps(
                        client,
                        requestId
                    );

                    await client.query("COMMIT");

                    return {
                        request_id: Number(requestId),
                        ...buildStepsPayload(refreshedSteps),
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            console.error(
                "Error claiming single request Master Data step:",
                error
            );
            throw error;
        }
    },

    // MDM grab (mass request): claims the open Master Data step across ALL items
    // of the batch in one UPDATE (single winner via approver_user_id IS NULL).
    claimMassRequestMdmStepByUser: async ({
        massRequestId,
        actorUserId,
        actorUsername,
    }) => {
        try {
            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    const actorIsMdmMaterial = await isActorMdmMaterialUser(
                        client,
                        actorUserId
                    );

                    if (!actorIsMdmMaterial) {
                        throw Object.assign(new Error("Forbidden: only an active MDM_MATERIAL user can claim the Master Data step"), { statusCode: 403, code: "MASS_REQUEST_MDM_CLAIM_FORBIDDEN" });
                    }

                    const batchItems = await loadMassBatchState(
                        client,
                        massRequestId,
                        { forUpdate: true }
                    );

                    if (batchItems.length === 0) {
                        throw Object.assign(new Error("Mass request not found"), { statusCode: 404, code: "MASS_REQUEST_NOT_FOUND" });
                    }

                    // The items currently waiting at Master Data. Before the
                    // first grab every in-flight item is there together — the
                    // manual stages move the batch as one.
                    const mdmItems = batchItems.filter(
                        item =>
                            isMassItemInFlight(item) &&
                            stepKindOf(item.activeStep) === STEP_KINDS.MDM
                    );

                    if (mdmItems.length === 0) {
                        throw Object.assign(new Error("Master Data step is not currently open for this mass request"), { statusCode: 409, code: "MASS_REQUEST_MDM_STEP_NOT_ACTIVE" });
                    }

                    if (mdmItems.some(item => hasActorApprovedEarlierStep(item.steps, item.activeStep, actorUserId))) {
                        throw Object.assign(new Error("Forbidden: you already acted as an approver on this request and cannot claim its Master Data step"), { statusCode: 403, code: "MASS_REQUEST_MDM_CLAIM_PRIOR_APPROVER" });
                    }

                    const won = await claimMdmMassItemStep(
                        client,
                        massRequestId,
                        actorUserId
                    );

                    if (!won) {
                        throw Object.assign(new Error("Master Data step has already been claimed"), { statusCode: 409, code: "ALREADY_CLAIMED" });
                    }

                    const refreshedItems = await loadMassBatchState(
                        client,
                        massRequestId
                    );
                    const refreshedSteps = (
                        refreshedItems.find(
                            item => String(item.id) === String(mdmItems[0].id)
                        ) ?? refreshedItems[0]
                    ).steps;

                    await client.query("COMMIT");

                    return {
                        mass_request_id: Number(massRequestId),
                        ...buildStepsPayload(refreshedSteps),
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            console.error(
                "Error claiming mass request Master Data step:",
                error
            );
            throw error;
        }
    },

    approveSingleRequestByAdmin: async ({
        requestId,
        actorUserId,
        actorUsername,
        remark,
        editedRequest,
        finalCodeSuffix,
        attachments = null,
    }) => {
        const savedFiles = [];
        const removedFilePaths = [];

        try {
            const result = await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    // --- Step-based routing (dynamic approver flow) ---
                    const snapshot =
                        await getLockedSingleRequestApprovalSnapshot(
                            client,
                            requestId
                        );

                    // Only a request actively awaiting approval can be approved.
                    // Guards against approving one sitting in Rework (e.g. after a
                    // SAP-error resubmit) before the requester has fixed the data
                    // — mirrors the rework/reject handlers.
                    if (snapshot.status !== "Submit") {
                        throw Object.assign(
                            new Error(
                                "Single request can only be approved while status is Submit"
                            ),
                            {
                                statusCode: 409,
                                code: "SINGLE_REQUEST_APPROVAL_STATUS_CONFLICT",
                            }
                        );
                    }

                    const normalizedTicketType =
                        normalizeSingleRequestTicketType(snapshot.ticket_type);
                    const safeRemark = remark ?? null;
                    const currentChangeExtendReason =
                        snapshot.change_extend_reason ?? null;
                    // Lazy require avoids a module-load cycle (MaterialTemplateModel
                    // re-exports template helpers from this service).
                    const MaterialTemplate = require("../models/MaterialTemplateModel");
                    const editablePatch =
                        await prepareSingleRequestApprovalEditPatch({
                            snapshot,
                            editedRequest,
                            // An approver corrects the request as part of approving it, so
                            // the material group is editable on this path too. A sub group
                            // sent alongside it is re-validated against the corrected group,
                            // not against the one the request was submitted with.
                            allowMaterialGroupChange: true,
                            getSubGroupById: module.exports.getSubGroupById,
                            validateMaterialRequestTemplate:
                                MaterialTemplate.validateMaterialRequestTemplate,
                        });

                    const steps = await loadSingleRequestSteps(client, requestId, {
                        forUpdate: true,
                    });
                    const activeStep = resolveActiveStep(steps);

                    if (!activeStep) {
                        throw Object.assign(new Error("Single request is already processed or not waiting for approval"), { statusCode: 409, code: "SINGLE_REQUEST_APPROVAL_CONFLICT" });
                    }

                    const activeStepLabel = stepLabel(activeStep);
                    const isMdmStep = activeStep.kind === STEP_KINDS.MDM;
                    const actorIsMdmMaterial = isMdmStep
                        ? await isActorMdmMaterialUser(client, actorUserId)
                        : false;

                    if (
                        !canActorActOnStep(activeStep, {
                            actorUserId,
                            actorUsername,
                            actorIsMdmMaterial,
                        })
                    ) {
                        throw Object.assign(new Error("Forbidden: only the assigned approver or ADMIN can approve this request"), { statusCode: 403, code: "SINGLE_REQUEST_APPROVAL_FORBIDDEN" });
                    }

                    // Staged attachment changes, carried with the approval into
                    // the same transaction: a validation failure below rolls
                    // the whole action back, so a rejected approval cannot
                    // leave files behind or rows orphaned. Reject never reaches
                    // this — the reject path takes no `attachments` param.
                    const attachmentInstructions =
                        normalizeAttachmentInstructions(attachments);

                    assertUploadsCameFromThisRequest(
                        attachmentInstructions?.newAttachments
                    );
                    assertAttachmentsSupportedForTicketType(
                        normalizedTicketType,
                        attachmentInstructions
                    );

                    let removedAttachments = [];

                    if (attachmentInstructions) {
                        const existingAttachments =
                            await getSingleRequestAttachments(
                                client,
                                requestId
                            );
                        const resolvedChange = resolveAttachmentChangeSet({
                            existingAttachments,
                            attachmentInstructions,
                            maxAttachments: SINGLE_REQUEST_MAX_ATTACHMENTS,
                            limitErrorCode:
                                "SINGLE_REQUEST_ATTACHMENT_LIMIT_EXCEEDED",
                        });
                        removedAttachments = resolvedChange.removedAttachments;
                        const attachmentCreatedAt = new Date();

                        await applySingleRequestAttachmentChange(client, {
                            requestId,
                            removedAttachments,
                            newAttachments: resolvedChange.newAttachments,
                            requestNo: snapshot.request_no,
                            createdAt: attachmentCreatedAt,
                            uploadedBy: actorUsername ?? null,
                        });
                        removedFilePaths.push(
                            ...removedAttachments.map(
                                attachment => attachment.file_path
                            )
                        );
                        savedFiles.push(
                            ...persistSingleRequestAttachmentFiles(
                                requestId,
                                snapshot.request_no,
                                resolvedChange.newAttachments,
                                attachmentCreatedAt
                            )
                        );
                    }

                    if (
                        normalizedTicketType ===
                            SINGLE_REQUEST_TICKET_TYPES.CREATE &&
                        Object.keys(editablePatch).length > 0
                    ) {
                        try {
                            await client.query(
                                `INSERT INTO mat_single_request_edit_history (
                                    request_id,
                                    request_no,
                                    approval_stage,
                                    approved_by_user_id,
                                    approve_remark,
                                    approved_at,
                                    material_group_id,
                                    material_sub_group_id,
                                    plant_code,
                                    sloc_code,
                                    material_description,
                                    base_uom,
                                    long_text_1,
                                    long_text_2,
                                    long_text_3,
                                    template_payload,
                                    created_by,
                                    created_at
                                ) VALUES (
                                    $1, $2, $3, $4, $5, NOW(), $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17
                                )`,
                                [
                                    snapshot.request_id,
                                    snapshot.request_no,
                                    activeStepLabel,
                                    actorUserId ?? null,
                                    safeRemark,
                                    snapshot.material_group_id ?? null,
                                    snapshot.material_sub_group_id ?? null,
                                    snapshot.plant_code ?? null,
                                    snapshot.sloc_code ?? null,
                                    snapshot.material_description ?? null,
                                    snapshot.base_uom ?? null,
                                    snapshot.long_text_1 ?? null,
                                    snapshot.long_text_2 ?? null,
                                    snapshot.long_text_3 ?? null,
                                    snapshot.template_payload ?? null,
                                    snapshot.created_by ?? null,
                                    snapshot.created_at ?? null,
                                ]
                            );
                        } catch (historyError) {
                            if (
                                isMissingSingleRequestEditHistoryTableError(
                                    historyError
                                )
                            ) {
                                console.warn(
                                    `mat_single_request_edit_history is missing; skipping edit history insert for request ${requestId}`
                                );
                            } else {
                                throw historyError;
                            }
                        }
                    }

                    if (Object.keys(editablePatch).length > 0) {
                        const editablePatchFields = Object.keys(editablePatch);
                        const assignments = editablePatchFields.map(
                            (field, index) => `${field} = $${index + 2}`
                        );

                        await client.query(
                            `UPDATE mat_single_request
                            SET ${assignments.join(", ")},
                                updated_at = NOW()
                            WHERE id = $1`,
                            [
                                requestId,
                                ...editablePatchFields.map(
                                    field => editablePatch[field]
                                ),
                            ]
                        );
                    }

                    // Master Data can change the sub material group in the same
                    // action that assigns the running number, and the codes on
                    // the snapshot were joined before that edit was written. Re-read
                    // them so the final code is composed from the group the request
                    // ends up with, not the one it arrived at this stage with.
                    const editedGroupIds =
                        Object.prototype.hasOwnProperty.call(
                            editablePatch,
                            "material_group_id"
                        ) ||
                        Object.prototype.hasOwnProperty.call(
                            editablePatch,
                            "material_sub_group_id"
                        );
                    const refreshedGroupCodes = editedGroupIds
                        ? await loadSingleRequestGroupCodes(client, requestId)
                        : null;

                    const nextSnapshot = {
                        ...snapshot,
                        ...editablePatch,
                        ...(refreshedGroupCodes ?? {}),
                        change_extend_reason:
                            editablePatch.change_extend_reason ??
                            currentChangeExtendReason,
                    };
                    const materialCode =
                        resolveSingleRequestMaterialCode(nextSnapshot);

                    // Change/Extend SAP-update only fires on the final (MDM) step.
                    if (
                        isMdmStep &&
                        normalizedTicketType ===
                            SINGLE_REQUEST_TICKET_TYPES.CHANGE
                    ) {
                        if (!materialCode) {
                            throw Object.assign(new Error("Material code is required for Change requests"), { statusCode: 400, code: "SINGLE_REQUEST_CHANGE_MATERIAL_CODE_REQUIRED" });
                        }

                        const sapUpdateQuery = `UPDATE mat_sap_data
                             SET name = $1,
                                 unit_of_measurement = $2,
                                 updated_at = NOW(),
                                 updated_by = $3
                             WHERE code = $4
                               AND (dffromclient IS NULL OR dffromclient = false)`;

                        const sapFilteredUpdateResult = await client.query(
                            sapUpdateQuery,
                            [
                                nextSnapshot.material_description ?? null,
                                nextSnapshot.base_uom ?? null,
                                actorUserId ?? null,
                                materialCode,
                            ]
                        );

                        if (sapFilteredUpdateResult.rowCount !== 1) {
                            throw Object.assign(new Error("Change request material code must match exactly one material"), { statusCode: 409, code: "SINGLE_REQUEST_CHANGE_MATERIAL_CODE_CONFLICT" });
                        }
                    }

                    if (
                        isMdmStep &&
                        normalizedTicketType ===
                            SINGLE_REQUEST_TICKET_TYPES.EXTEND
                    ) {
                        if (!materialCode) {
                            throw Object.assign(new Error("Material code is required for Extend requests"), { statusCode: 400, code: "SINGLE_REQUEST_EXTEND_MATERIAL_CODE_REQUIRED" });
                        }

                        const materialExistsResult = await client.query(
                            `SELECT 1
                             FROM mat_sap_data
                             WHERE code = $1`,
                            [materialCode]
                        );

                        if (materialExistsResult.rowCount !== 1) {
                            throw Object.assign(new Error("Extend request material code was not found"), { statusCode: 404, code: "SINGLE_REQUEST_EXTEND_MATERIAL_CODE_NOT_FOUND" });
                        }

                        const selectedPlantCode = String(
                            nextSnapshot.plant_code || ""
                        ).trim();
                        const selectedStorageLocation = String(
                            nextSnapshot.sloc_code || ""
                        ).trim();

                        if (!selectedPlantCode || !selectedStorageLocation) {
                            throw Object.assign(new Error("Plant and storage location are required"), { statusCode: 400, code: "SINGLE_REQUEST_EXTEND_LOCATION_REQUIRED" });
                        }

                        const locations = await module.exports.getLocationAndPlant();
                        const hasMatchingLocation = locations.some(
                            location =>
                                String(location.plant_code || "").trim() ===
                                    selectedPlantCode &&
                                String(
                                    location.storage_location || ""
                                ).trim() === selectedStorageLocation
                        );

                        if (!hasMatchingLocation) {
                            throw Object.assign(new Error("Selected plant and storage location were not found"), { statusCode: 400, code: "SINGLE_REQUEST_EXTEND_LOCATION_NOT_FOUND" });
                        }

                        const sapExtendUpdateResult = await client.query(
                            `UPDATE mat_sap_data
                             SET plant_code = $1,
                                 sloc_code = $2,
                                 updated_at = NOW(),
                                 updated_by = $3
                             WHERE code = $4
                               AND (dffromclient IS NULL OR dffromclient = false)`,
                            [
                                selectedPlantCode,
                                selectedStorageLocation,
                                actorUserId ?? null,
                                materialCode,
                            ]
                        );

                        if (sapExtendUpdateResult.rowCount !== 1) {
                            throw Object.assign(new Error("Extend request material code must match exactly one material"), { statusCode: 409, code: "SINGLE_REQUEST_EXTEND_MATERIAL_CODE_CONFLICT" });
                        }
                    }

                    // Final-code generation: only when the active step is MDM
                    // (last) AND this is a Create ticket.
                    const finalCode =
                        isMdmStep && normalizedTicketType === "Create"
                            ? buildSingleRequestFinalCode({
                                  materialGroupCode:
                                      nextSnapshot.material_group_code,
                                  materialSubGroupCode:
                                      nextSnapshot.material_sub_group_code,
                                  finalCodeSuffix,
                              })
                            : null;

                    // Uniqueness guard: the assembled code must not collide with
                    // an existing SAP material (mat_sap_data mirror) nor with a
                    // final_code already taken by another request still on its
                    // way to SAP (DONE but not yet synced into mat_sap_data).
                    // A cancelled request releases its code: it is terminal, so
                    // it can never reach SAP and claim the code back.
                    if (finalCode) {
                        const buildDuplicateFinalCodeError = message =>
                            Object.assign(new Error(message), {
                                statusCode: 409,
                                code: "SINGLE_REQUEST_FINAL_CODE_ALREADY_EXISTS",
                                errors: [
                                    { fieldKey: "finalCodeSuffix", message },
                                ],
                            });

                        const sapDuplicate = await client.query(
                            `SELECT 1 FROM mat_sap_data WHERE code = $1 LIMIT 1`,
                            [finalCode]
                        );
                        if (sapDuplicate.rowCount > 0) {
                            throw buildDuplicateFinalCodeError(
                                `Material code ${finalCode} already exists in SAP master data. Use a different running number.`
                            );
                        }

                        const requestDuplicate = await client.query(
                            `SELECT request_no FROM mat_single_request
                             WHERE final_code = $1 AND id <> $2
                               AND UPPER(COALESCE(status, '')) <> 'CANCEL'
                             LIMIT 1`,
                            [finalCode, requestId]
                        );
                        if (requestDuplicate.rowCount > 0) {
                            throw buildDuplicateFinalCodeError(
                                `Material code ${finalCode} is already used by request ${requestDuplicate.rows[0].request_no}. Use a different running number.`
                            );
                        }
                    }

                    // Advance: mark the active step APPROVED. For MANUAL the
                    // approver is already fixed; for MDM, set the approver to the
                    // claimer (COALESCE keeps the existing claim if present).
                    const approvePatch = buildStepApprovePatch({
                        remark: safeRemark,
                    });
                    await updateSingleRequestStepRow(client, activeStep.id, {
                        ...approvePatch.step,
                        approver_user_id:
                            activeStep.approver_user_id ?? actorUserId ?? null,
                    });

                    // Recompute the next active step from the post-approval state.
                    const nextSteps = steps.map(step =>
                        step.id === activeStep.id
                            ? { ...step, status: "APPROVED" }
                            : step
                    );
                    const nextActive = resolveActiveStep(nextSteps);
                    // When the just-approved step was MANUAL and the next active
                    // step is MDM, no auto-assignment is needed — the MDM row
                    // already exists unclaimed (approver_user_id NULL) and becomes
                    // visible to the open queue automatically.

                    const headerPatch = {
                        assigned_to: nextActive
                            ? stepLabel(nextActive)
                            : "Completed",
                        status: nextActive ? "Submit" : "DONE",
                    };
                    if (finalCode) {
                        headerPatch.final_code = finalCode;
                    }
                    if (!nextActive) {
                        // Only Create needs Oracle staging. Change/Extend are
                        // complete as soon as Master Data approves them.
                        if (
                            normalizedTicketType ===
                            SINGLE_REQUEST_TICKET_TYPES.CREATE
                        ) {
                            headerPatch.sap_push_status = "PENDING";
                        } else {
                            headerPatch.sap_push_status = null;
                        }
                    }

                    await updateSingleRequestColumns(
                        client,
                        requestId,
                        headerPatch
                    );
                    await insertRequestComment(client, {
                        requestKind: REQUEST_COMMENT_KINDS.SINGLE,
                        requestId,
                        eventType: REQUEST_COMMENT_EVENTS.APPROVE,
                        stage: activeStepLabel,
                        actorUserId,
                        comment: appendCommentNote(
                            safeRemark,
                            buildAttachmentRemovalNote(removedAttachments)
                        ),
                    });
                    await client.query("COMMIT");
                    deleteSingleRequestStoredFiles(removedFilePaths);

                    return {
                        request_id: Number(requestId),
                        stage: activeStepLabel,
                        status: headerPatch.status,
                        assigned_to: headerPatch.assigned_to,
                        final_code: finalCode,
                        ticket_type: normalizedTicketType,
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });

            // Immediate SAP staging push for a completed Create request.
            // Best-effort + out-of-transaction: the request is already committed
            // DONE with sap_push_status='PENDING',
            // so a push failure here leaves it PENDING (recoverable) and must
            // NOT fail the approval response. The cron can retry pending pushes
            // and reconcile SAP's write-back.
            if (
                result &&
                result.status === "DONE" &&
                result.ticket_type === SINGLE_REQUEST_TICKET_TYPES.CREATE
            ) {
                try {
                    await materialSapStagingService.pushPendingMaterialsToSapStaging(
                        { requestId, limit: 1 }
                    );
                } catch (pushError) {
                    console.error(
                        `Immediate SAP staging push failed for request ${requestId}:`,
                        pushError
                    );
                }
            }

            return result;
        } catch (error) {
            for (const savedFile of savedFiles) {
                if (fs.existsSync(savedFile)) {
                    fs.unlinkSync(savedFile);
                }
            }

            console.error("Error approving single request by admin:", error);
            throw error;
        }
    },

    createSingleRequest: async ({
        ticketType,
        materialCode = null,
        changeExtendReason = null,
        comment = null,
        materialGroupId,
        materialSubGroupId,
        requestFields = {},
        templateValues = {},
        templateConfig = null,
        attachments = [],
        createdBy,
        createdByUsername = null,
    }) => {
        const savedFiles = [];

        try {
            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    const {
                        rows: [{ next_id: nextId }],
                    } = await client.query(
                        "SELECT nextval(pg_get_serial_sequence('mat_single_request', 'id')) AS next_id"
                    );

                    const normalizedPersistedRequestFields = {
                        ...requestFields,
                    };
                    const storedMaterialCode = String(
                        materialCode ??
                            normalizedPersistedRequestFields.material_number ??
                            normalizedPersistedRequestFields.material_code ??
                            ""
                    ).trim() || null;

                    if (
                        storedMaterialCode &&
                        !normalizedPersistedRequestFields.material_number
                    ) {
                        normalizedPersistedRequestFields.material_number =
                            storedMaterialCode;
                    }

                    if (templateConfig && Object.keys(templateValues).length > 0) {
                        const generated = buildMaterialDescriptionAndLongText(
                            templateValues,
                            templateConfig
                        );
                        normalizedPersistedRequestFields.material_description =
                            generated.material_description ||
                            normalizedPersistedRequestFields.material_description;
                        normalizedPersistedRequestFields.long_text_1 =
                            generated.long_text_1 ||
                            normalizedPersistedRequestFields.long_text_1;
                        normalizedPersistedRequestFields.long_text_2 =
                            generated.long_text_2 ||
                            normalizedPersistedRequestFields.long_text_2;
                        normalizedPersistedRequestFields.long_text_3 =
                            generated.long_text_3 ||
                            normalizedPersistedRequestFields.long_text_3;
                    }

                    const requestNo = String(1000000000 + Number(nextId));
                    const payload = JSON.stringify({
                        requestFields: normalizedPersistedRequestFields,
                        templateValues,
                    });
                    const normalizedTicketType =
                        normalizeSingleRequestTicketType(ticketType);
                    // New dynamic-approver flow: freeze the manual approver chain
                    // from mat_approvers_matrix_level and build the ordered step
                    // plan (1..N manual + MDM last, with skips by ticket type).
                    const chain = await loadRequesterChain(client, createdBy);
                    const plan = buildApprovalStepPlan({
                        ticketType: normalizedTicketType,
                        chain,
                    });

                    const insertResult = await client.query(
                        CREATE_SINGLE_REQUEST_INSERT_QUERY,
                        [
                            nextId,
                            requestNo,
                            normalizedTicketType,
                            String(changeExtendReason || "").trim() || null,
                            materialGroupId,
                            materialSubGroupId || null,
                            normalizedPersistedRequestFields.plant || null,
                            normalizedPersistedRequestFields.storage_location ||
                                null,
                            normalizedPersistedRequestFields.material_description,
                            normalizedPersistedRequestFields.base_unit_of_measure ||
                                normalizedPersistedRequestFields.base_uom,
                            normalizedPersistedRequestFields.long_text_1 || null,
                            normalizedPersistedRequestFields.long_text_2 || null,
                            normalizedPersistedRequestFields.long_text_3 || null,
                            payload,
                            stepLabel(plan[0]),
                            createdBy,
                        ]
                    );

                    await insertSingleRequestApprovalSteps(
                        client,
                        nextId,
                        plan
                    );

                    // Opens the request's comment thread. Change/Extend asks
                    // for a reason on the form itself; Create has no such
                    // field, so it falls back to the optional submit dialog's
                    // comment instead.
                    await insertRequestComment(client, {
                        requestKind: REQUEST_COMMENT_KINDS.SINGLE,
                        requestId: nextId,
                        eventType: REQUEST_COMMENT_EVENTS.SUBMIT,
                        actorUserId: createdBy,
                        comment: changeExtendReason || comment,
                    });

                    const createdAt =
                        insertResult.rows[0]?.created_at ?? new Date();
                    const resolvedAttachments = attachments.map(file => ({
                        tempPath: file.tempPath,
                        file_name: file.originalName,
                        file_path: path.posix.join(
                            SINGLE_REQUEST_ATTACHMENT_ROOT,
                            formatAttachmentDateSegment(createdAt),
                            String(requestNo ?? nextId),
                            path.basename(String(file.newName))
                        ),
                        file_type: file.mimeType,
                    }));
                    const persistedAttachments = resolvedAttachments.map(
                        ({ file_name, file_path, file_type }) => ({
                            file_name,
                            file_path,
                            file_type,
                        })
                    );
                    for (const attachment of resolvedAttachments) {
                        await client.query(
                            `INSERT INTO mat_single_request_attachment (
                                request_id,
                                file_name,
                                file_path,
                                file_type,
                                created_at
                            ) VALUES ($1, $2, $3, $4, NOW())`,
                            [
                                nextId,
                                attachment.file_name,
                                attachment.file_path,
                                attachment.file_type,
                            ]
                        );
                    }

                    const publicDir = SINGLE_REQUEST_PUBLIC_DIRECTORY;

                    for (const attachment of resolvedAttachments) {
                        const finalPath = path.join(
                            publicDir,
                            attachment.file_path
                        );
                        const finalDir = path.dirname(finalPath);

                        if (!fs.existsSync(finalDir)) {
                            fs.mkdirSync(finalDir, { recursive: true });
                        }

                        const rawData = fs.readFileSync(attachment.tempPath);
                        fs.writeFileSync(finalPath, rawData);
                        savedFiles.push(finalPath);
                    }

                    await client.query("COMMIT");

                    return {
                        ...insertResult.rows[0],
                        material_code: storedMaterialCode,
                        attachments: persistedAttachments,
                        approvalSteps: plan,
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            for (const savedFile of savedFiles) {
                if (fs.existsSync(savedFile)) {
                    fs.unlinkSync(savedFile);
                }
            }

            console.error("Error creating single material request:", error);
            throw error;
        }
    },
    createMassRequest: async ({
        rows = [],
        attachmentsByRow = [],
        createdBy,
        createdByUsername = null,
        massRequestReason = null,
    }) => {
        const savedFiles = [];

        try {
            // Pure body-shape check: settle it before a transaction is opened.
            // The grid only ever offers Create; this is the server-side backstop
            // (see assertMassRequestRowsAreCreateOnly for why the rest of the
            // mass pipeline depends on it).
            assertMassRequestRowsAreCreateOnly(rows);

            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    const {
                        rows: [{ next_id: nextMassId }],
                    } = await client.query(
                        "SELECT nextval(pg_get_serial_sequence('mat_mass_request', 'id')) AS next_id"
                    );
                    const massRequestNo = String(
                        2000000000 + Number(nextMassId)
                    );

                    // Mass requests are always CREATE — freeze the manual chain
                    // once and reuse the same plan for every item.
                    const massChain = await loadRequesterChain(
                        client,
                        createdBy
                    );
                    const massPlan = buildApprovalStepPlan({
                        ticketType: "Create",
                        chain: massChain,
                    });
                    const massFirstStepLabel = stepLabel(massPlan[0]);

                    const massHeaderResult = await client.query(
                        `INSERT INTO mat_mass_request (
                            id,
                            mass_request_no,
                            item_count,
                            mass_request_reason,
                            created_by,
                            created_by_username,
                            created_at,
                            updated_at
                        ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
                        RETURNING id, mass_request_no, item_count, mass_request_reason, created_by, created_by_username, created_at`,
                        [
                            nextMassId,
                            massRequestNo,
                            rows.length,
                            String(massRequestReason || "").trim() || null,
                            createdBy,
                            createdByUsername,
                        ]
                    );
                    // Opens the batch's comment thread. The reason is asked for
                    // once per batch, not per item, so this is the only submit
                    // comment a mass request has.
                    await insertRequestComment(client, {
                        requestKind: REQUEST_COMMENT_KINDS.MASS,
                        requestId: nextMassId,
                        eventType: REQUEST_COMMENT_EVENTS.SUBMIT,
                        actorUserId: createdBy,
                        comment: massRequestReason,
                    });
                    // One statement per table instead of one per row: the
                    // ids are reserved up front so request_no and item_no can
                    // be paired with them here rather than read back.
                    const itemIds = await allocateMassItemIds(
                        client,
                        rows.length
                    );
                    const massCreatedAt =
                        massHeaderResult.rows[0]?.created_at ?? new Date();
                    const itemDrafts = rows.map((row, itemIndex) => ({
                        id: itemIds[itemIndex],
                        massRequestId: nextMassId,
                        itemNo: itemIndex + 1,
                        requestNo: String(3000000000 + itemIds[itemIndex]),
                        ticketType: "Create",
                        plantCode: String(row.plant || "").trim() || null,
                        slocCode: String(row.sloc || "").trim() || null,
                        materialGroup:
                            String(row.materialGroup || "").trim() || null,
                        materialSubGroup:
                            String(row.materialSubGroup || "").trim() || null,
                        materialDescription: String(row.description || "").trim(),
                        poText: String(row.poText || "").trim() || null,
                        baseUom: String(row.uom || "").trim(),
                        spesifikasiTambahan:
                            String(row.spesifikasiTambahan || "").trim() || null,
                        assignedTo: massFirstStepLabel,
                        createdBy,
                    }));

                    await insertMassRequestItems(client, itemDrafts);
                    await insertMassItemApprovalStepsBatch(
                        client,
                        itemIds,
                        massPlan
                    );

                    // Flat across the whole batch, grouped by item in order, so
                    // the rows coming back can be handed to the right item.
                    const attachmentDrafts = [];
                    for (const draft of itemDrafts) {
                        const rowAttachments =
                            attachmentsByRow[draft.itemNo - 1] || [];

                        for (const file of rowAttachments) {
                            attachmentDrafts.push({
                                itemId: draft.id,
                                fileName: file.originalName,
                                filePath: path.posix.join(
                                    MASS_REQUEST_ATTACHMENT_ROOT,
                                    formatAttachmentDateSegment(massCreatedAt),
                                    String(draft.requestNo),
                                    path.basename(String(file.newName))
                                ),
                                fileType: file.mimeType,
                                tempPath: file.tempPath,
                            });
                        }
                    }

                    const persistedAttachments =
                        await insertMassRequestAttachmentsBatch(
                            client,
                            attachmentDrafts
                        );
                    const attachmentsByItemId = new Map(
                        itemDrafts.map(draft => [draft.id, []])
                    );
                    let groupedAttachmentCount = 0;
                    for (const persisted of persistedAttachments) {
                        const itemAttachments = attachmentsByItemId.get(
                            Number(persisted.item_id)
                        );

                        if (itemAttachments) {
                            itemAttachments.push(persisted);
                            groupedAttachmentCount += 1;
                        }
                    }

                    // Every row that was inserted has to land on the item it
                    // belongs to. One that cannot be placed is committed to the
                    // table but missing from the response, so the requester is
                    // told the item has no files while the files are there.
                    // Fail the submit rather than answer with a partial list.
                    if (groupedAttachmentCount !== attachmentDrafts.length) {
                        console.error(
                            `Mass request ${massRequestNo}: matched ${groupedAttachmentCount} of ${attachmentDrafts.length} attachments to an item`
                        );
                        throw Object.assign(
                            new Error("Failed to save mass request attachments"),
                            {
                                statusCode: 500,
                                code: "MASS_REQUEST_ATTACHMENT_PERSIST_MISMATCH",
                            }
                        );
                    }

                    // Files are written once, after every insert has succeeded:
                    // a failed insert then leaves nothing on disk to clean up.
                    const publicDir = MASS_REQUEST_PUBLIC_DIRECTORY;
                    for (const attachment of attachmentDrafts) {
                        const finalPath = path.join(
                            publicDir,
                            attachment.filePath
                        );
                        const finalDir = path.dirname(finalPath);
                        if (!fs.existsSync(finalDir)) {
                            fs.mkdirSync(finalDir, { recursive: true });
                        }
                        const rawData = fs.readFileSync(attachment.tempPath);
                        fs.writeFileSync(finalPath, rawData);
                        savedFiles.push(finalPath);
                    }

                    const insertedItems = itemDrafts.map(draft => ({
                        // id is bigserial, which the driver reads back as a
                        // string; the response carried that type before the
                        // ids were reserved up front, so keep it.
                        id: String(draft.id),
                        item_no: draft.itemNo,
                        request_no: draft.requestNo,
                        ticket_type: draft.ticketType,
                        status: "Submit",
                        assigned_to: draft.assignedTo,
                        created_by: draft.createdBy,
                        created_at: massCreatedAt,
                        attachments: attachmentsByItemId.get(draft.id) ?? [],
                    }));

                    await client.query("COMMIT");

                    return {
                        ...massHeaderResult.rows[0],
                        items: insertedItems,
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            for (const savedFile of savedFiles) {
                if (fs.existsSync(savedFile)) {
                    fs.unlinkSync(savedFile);
                }
            }

            console.error("Error creating mass material request:", error);
            throw error;
        }
    },

    getMassRequestsByUser: async createdBy => {
        try {
            return await DBClientWrapper(async client => {
                const result = await runMassRequestsByUserQuery(
                    client,
                    createdBy
                );

                return result.rows.map(applyMassRequesterView);
            });
        } catch (error) {
            console.error("Error fetching mass requests by user:", error);
            throw error;
        }
    },

    hasActiveSingleRequest: async ({ materialCode, ticketType }) => {
        const normalizedTicketType = normalizeSingleRequestTicketType(ticketType);

        if (normalizedTicketType === SINGLE_REQUEST_TICKET_TYPES.CREATE) {
            return false;
        }

        try {
            return await DBClientWrapper(async client => {
                const result = await client.query(
                    `SELECT 1
                     FROM mat_single_request r
                     WHERE r.ticket_type = $1
                       AND ${SINGLE_REQUEST_MATERIAL_CODE_SQL} = $2
                       AND r.assigned_to NOT IN ('Completed', 'Cancelled')
                     LIMIT 1`,
                    [normalizedTicketType, materialCode]
                );
                return result.rows.length > 0;
            });
        } catch (error) {
            console.error("Error checking active single request:", error);
            throw error;
        }
    },

    getSingleRequestsByUser: async createdBy => {
        try {
            return await DBClientWrapper(async client => {
                const result = await runSingleRequestListQuery(
                    client,
                    "r.created_by = $1",
                    [createdBy]
                );

                return result.rows.map(attachStepPayloadToRow);
            });
        } catch (error) {
            console.error("Error fetching single requests by user:", error);
            throw error;
        }
    },

    getSingleRequestById: async ({ requestId, actorUserId, actorUsername }) => {
        try {
            return await DBClientWrapper(async client => {
                const result = await runSingleRequestListQuery(
                    client,
                    "r.id = $1",
                    [requestId]
                );
                const row = result.rows[0]
                    ? attachStepPayloadToRow(result.rows[0])
                    : undefined;

                if (!row) {
                    throw Object.assign(new Error("Single request not found"), { statusCode: 404, code: "SINGLE_REQUEST_NOT_FOUND" });
                }

                if (
                    !isAdminMaterialApprover(actorUsername) &&
                    String(row.requester_user_id || "") !==
                        String(actorUserId || "")
                ) {
                    throw Object.assign(new Error("Forbidden: only requester or ADMIN can view this request"), { statusCode: 403, code: "SINGLE_REQUEST_VIEW_FORBIDDEN" });
                }

                return row;
            });
        } catch (error) {
            console.error("Error fetching single request by id:", error);
            throw error;
        }
    },

    getSingleRequestApprovalInbox: async (actorUserId, actorUsername, scope) => {
        try {
            return await DBClientWrapper(async client => {
                const result = await runSingleRequestApprovalInboxQuery(client);
                const actorIsMdmMaterial = await isActorMdmMaterialUser(
                    client,
                    actorUserId
                );

                return applyStepInboxVisibility(result.rows, {
                    actorUserId,
                    actorUsername,
                    actorIsMdmMaterial,
                    scope,
                });
            });
        } catch (error) {
            console.error(
                "Error fetching single request approval inbox:",
                error
            );
            throw error;
        }
    },

    // Three mutually exclusive rework modes, all reached through this one entry
    // point so the status/actor gates below cannot be bypassed by picking one:
    //   neither field  -> back to the requester (original behaviour)
    //   reworkToLevel  -> rewind to that MANUAL step
    //   newApprovers   -> Master Data replaces the whole MANUAL chain
    // `notifyVia` is orthogonal and defaults to APP; on EMAIL it also requires
    // the (editable) `emailSubject` / `emailBody` the dialog prefilled from
    // getSingleRequestReworkEmailTemplate.
    requestSingleRequestRework: async ({
        requestId,
        actorUserId,
        actorUsername,
        reason,
        reworkToLevel = null,
        newApprovers = null,
        notifyVia = null,
        emailSubject = null,
        emailBody = null,
        emailAttachments = null,
        attachments = null,
    }) => {
        const savedFiles = [];
        const removedFilePaths = [];

        try {
            // Pure body-shape checks: settle them before a transaction is
            // opened rather than BEGIN/ROLLBACK for a malformed request.
            const notifyChannel = normalizeReworkNotifyVia(
                notifyVia,
                "SINGLE_REQUEST"
            );
            const mailContent = assertReworkEmailContent(
                notifyChannel,
                { emailSubject, emailBody, emailAttachments },
                "SINGLE_REQUEST"
            );
            const replaceChain = isChainReplaceRequested(newApprovers);

            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    const snapshot =
                        await getLockedSingleRequestApprovalSnapshot(
                            client,
                            requestId
                        );

                    if (snapshot.status !== "Submit") {
                        throw Object.assign(new Error("Single request rework can only be requested while status is Submit"), { statusCode: 409, code: "SINGLE_REQUEST_REWORK_STATUS_CONFLICT" });
                    }

                    const steps = await loadSingleRequestSteps(
                        client,
                        requestId,
                        { forUpdate: true }
                    );
                    const activeStep = resolveActiveStep(steps);

                    if (!activeStep) {
                        throw Object.assign(new Error("Single request is already processed or not waiting for approval"), { statusCode: 409, code: "SINGLE_REQUEST_REWORK_CONFLICT" });
                    }

                    const actorIsMdmMaterial =
                        activeStep.kind === STEP_KINDS.MDM
                            ? await isActorMdmMaterialUser(client, actorUserId)
                            : false;

                    if (
                        !canActorActOnStep(activeStep, {
                            actorUserId,
                            actorUsername,
                            actorIsMdmMaterial,
                        })
                    ) {
                        throw Object.assign(new Error("Forbidden: only the assigned approver or ADMIN can request rework"), { statusCode: 403, code: "SINGLE_REQUEST_REWORK_FORBIDDEN" });
                    }

                    // Staged attachment changes, carried with the rework into
                    // the same transaction, ahead of every exit branch below
                    // (rewind/to-requester, chain-replace, and the email-only
                    // correspondence path all commit past this point).
                    const normalizedTicketType = normalizeSingleRequestTicketType(
                        snapshot.ticket_type
                    );
                    const attachmentInstructions =
                        normalizeAttachmentInstructions(attachments);

                    assertUploadsCameFromThisRequest(
                        attachmentInstructions?.newAttachments
                    );
                    assertAttachmentsSupportedForTicketType(
                        normalizedTicketType,
                        attachmentInstructions
                    );

                    let removedAttachments = [];

                    if (attachmentInstructions) {
                        const existingAttachments =
                            await getSingleRequestAttachments(
                                client,
                                requestId
                            );
                        const resolvedChange = resolveAttachmentChangeSet({
                            existingAttachments,
                            attachmentInstructions,
                            maxAttachments: SINGLE_REQUEST_MAX_ATTACHMENTS,
                            limitErrorCode:
                                "SINGLE_REQUEST_ATTACHMENT_LIMIT_EXCEEDED",
                        });
                        removedAttachments = resolvedChange.removedAttachments;
                        const attachmentCreatedAt = new Date();

                        await applySingleRequestAttachmentChange(client, {
                            requestId,
                            removedAttachments,
                            newAttachments: resolvedChange.newAttachments,
                            requestNo: snapshot.request_no,
                            createdAt: attachmentCreatedAt,
                            uploadedBy: actorUsername ?? null,
                        });
                        removedFilePaths.push(
                            ...removedAttachments.map(
                                attachment => attachment.file_path
                            )
                        );
                        savedFiles.push(
                            ...persistSingleRequestAttachmentFiles(
                                requestId,
                                snapshot.request_no,
                                resolvedChange.newAttachments,
                                attachmentCreatedAt
                            )
                        );
                    }

                    const attachmentRemovalNote =
                        buildAttachmentRemovalNote(removedAttachments);

                    if (replaceChain) {
                        const plan = buildStepChainReplacePlan({
                            steps,
                            activeStep,
                            newApprovers,
                            reworkToLevel,
                            requesterUserId:
                                snapshot.requester_user_id ??
                                snapshot.created_by,
                            actorUserId,
                            reason,
                            codePrefix: "SINGLE_REQUEST",
                        });

                        const approverEmails =
                            await assertActiveApproverUsersExist(
                                client,
                                plan.approverIds,
                                "SINGLE_REQUEST"
                            );

                        // "Via email" is CORRESPONDENCE ONLY (product decision
                        // 2026-08-07). The picked person is the RECIPIENT of a
                        // mail, not a new approver: the request is not
                        // reassigned, so nothing here writes a step row or the
                        // header. It stays claimed at Master Data, MDM reads the
                        // replies, edits by hand and carries on in-app. `plan`
                        // is still built above because its validation is the
                        // contract on the recipient list (distinct, not the
                        // requester, not the MDM claimer) — only its patches go
                        // unused. `reason` is likewise validated (the plan
                        // builder requires it) and then deliberately dropped:
                        // there is no rework to record it against.
                        if (mailContent) {
                            // Otherwise read-only: COMMIT mainly drops the FOR
                            // UPDATE locks. It also persists any staged
                            // attachment change applied above — a reviewer can
                            // still attach/remove files on this path even
                            // though the step itself is untouched. A removal
                            // still needs its audit line even with no rework
                            // reason recorded on this path.
                            if (attachmentRemovalNote) {
                                await insertRequestComment(client, {
                                    requestKind: REQUEST_COMMENT_KINDS.SINGLE,
                                    requestId,
                                    eventType:
                                        REQUEST_COMMENT_EVENTS.CORRESPONDENCE,
                                    stage: stepLabel(activeStep),
                                    actorUserId,
                                    comment: attachmentRemovalNote,
                                });
                            }
                            await client.query("COMMIT");
                            deleteSingleRequestStoredFiles(removedFilePaths);

                            const notify = await sendReworkChainReplaceEmail(
                                client,
                                {
                                    mailContent,
                                    requestKind: "SINGLE",
                                    requestId: Number(requestId),
                                    requestNo: snapshot.request_no ?? null,
                                    approverUserId: plan.approverIds[0],
                                    approverEmail:
                                        approverEmails.get(
                                            String(plan.approverIds[0])
                                        ) ?? null,
                                    requesterUserId:
                                        snapshot.requester_user_id ??
                                        snapshot.created_by ??
                                        null,
                                    actorUserId,
                                }
                            );

                            return {
                                request_id: Number(requestId),
                                stage: stepLabel(activeStep),
                                // The request's CURRENT values, unchanged — the
                                // client must not repaint the row as moved.
                                status: snapshot.status,
                                assigned_to:
                                    snapshot.assigned_to ??
                                    stepLabel(activeStep),
                                notify,
                                emailOnly: true,
                            };
                        }

                        // Order is forced by UNIQUE (request_id, level): the old
                        // MANUAL rows go first, then the surviving MDM row moves
                        // up to N+1, and only then can 1..N be inserted.
                        await client.query(
                            `DELETE FROM mat_single_request_approval_step
                              WHERE request_id = $1
                                AND kind = $2`,
                            [requestId, STEP_KINDS.MANUAL]
                        );
                        // approver_user_id / claimed_at are not in the patch, so
                        // the Master Data grab survives the rewrite.
                        await updateSingleRequestStepRow(
                            client,
                            plan._meta.mdmStep.id,
                            plan.mdmStep
                        );
                        await insertSingleRequestApprovalSteps(
                            client,
                            requestId,
                            plan.manualSteps
                        );
                        await updateSingleRequestColumns(client, requestId, {
                            ...plan.header,
                            rework_by_user_id: actorUserId ?? null,
                        });
                        await insertRequestComment(client, {
                            requestKind: REQUEST_COMMENT_KINDS.SINGLE,
                            requestId,
                            eventType: REQUEST_COMMENT_EVENTS.REWORK,
                            stage: stepLabel(activeStep),
                            actorUserId,
                            comment: appendCommentNote(
                                plan._meta.reason,
                                attachmentRemovalNote
                            ),
                        });
                        await client.query("COMMIT");
                        deleteSingleRequestStoredFiles(removedFilePaths);

                        // Post-commit on purpose (see buildReworkNotifyResult).
                        // Always the APP block: the EMAIL channel returned above
                        // without reassigning anything, so a reassignment can
                        // only have been asked for in-app.
                        const notify = buildReworkNotifyResult(notifyChannel, {
                            requestId: Number(requestId),
                            requestNo: snapshot.request_no ?? null,
                            approverUserIds: plan.approverIds,
                            reason: plan._meta.reason,
                        });

                        return {
                            request_id: Number(requestId),
                            stage: stepLabel(activeStep),
                            status: plan.header.status,
                            assigned_to: plan.header.assigned_to,
                            notify,
                        };
                    }

                    const targetLevel = normalizeReworkToLevel(reworkToLevel);
                    const reworkPatch =
                        targetLevel === null
                            ? buildStepReworkPatch({
                                  activeStep,
                                  reason,
                              })
                            : buildStepRewindPatch({
                                  steps,
                                  activeStep,
                                  reworkToLevel: targetLevel,
                                  reason,
                              });

                    await updateSingleRequestStepRow(client, activeStep.id, {
                        ...reworkPatch.step,
                        approver_user_id:
                            activeStep.approver_user_id ?? actorUserId ?? null,
                    });
                    if (reworkPatch.targetStep) {
                        await updateSingleRequestStepRow(
                            client,
                            reworkPatch._meta.targetStep.id,
                            reworkPatch.targetStep
                        );
                    }
                    await updateSingleRequestColumns(client, requestId, {
                        ...reworkPatch.header,
                        rework_by_user_id: actorUserId ?? null,
                    });
                    // Recorded against the stage that SENT it back, which is the
                    // active step for both variants — a rewind moves the request
                    // to an earlier approver, but Master Data is who wrote the
                    // reason.
                    await insertRequestComment(client, {
                        requestKind: REQUEST_COMMENT_KINDS.SINGLE,
                        requestId,
                        eventType: REQUEST_COMMENT_EVENTS.REWORK,
                        stage: stepLabel(activeStep),
                        actorUserId,
                        comment: appendCommentNote(
                            reworkPatch.header.rework_reason,
                            attachmentRemovalNote
                        ),
                    });
                    await client.query("COMMIT");
                    deleteSingleRequestStoredFiles(removedFilePaths);

                    return {
                        request_id: Number(requestId),
                        stage: stepLabel(activeStep),
                        status: reworkPatch.header.status,
                        assigned_to: reworkPatch.header.assigned_to,
                        // Post-commit on purpose (see buildReworkNotifyResult).
                        // No mail even on the EMAIL channel: rework-to-requester
                        // and rewind pick nobody, so there is no address the
                        // notification could be sent to.
                        notify: buildReworkNotifyResult(notifyChannel, {
                            requestId: Number(requestId),
                            requestNo: snapshot.request_no ?? null,
                            approverUserIds: [],
                            reason,
                        }),
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            for (const savedFile of savedFiles) {
                if (fs.existsSync(savedFile)) {
                    fs.unlinkSync(savedFile);
                }
            }

            console.error("Error requesting single request rework:", error);
            throw error;
        }
    },

    rejectSingleRequestByAdmin: async ({
        requestId,
        actorUserId,
        actorUsername,
        reason,
    }) => {
        try {
            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    const snapshot =
                        await getLockedSingleRequestApprovalSnapshot(
                            client,
                            requestId
                        );

                    if (snapshot.status !== "Submit") {
                        throw Object.assign(new Error("Single request reject can only be processed while status is Submit"), { statusCode: 409, code: "SINGLE_REQUEST_REJECT_STATUS_CONFLICT" });
                    }

                    const steps = await loadSingleRequestSteps(
                        client,
                        requestId,
                        { forUpdate: true }
                    );
                    const activeStep = resolveActiveStep(steps);

                    if (!activeStep) {
                        throw Object.assign(new Error("Single request is already processed or not waiting for approval"), { statusCode: 409, code: "SINGLE_REQUEST_REJECT_CONFLICT" });
                    }

                    const actorIsMdmMaterial =
                        activeStep.kind === STEP_KINDS.MDM
                            ? await isActorMdmMaterialUser(client, actorUserId)
                            : false;

                    if (
                        !canActorActOnStep(activeStep, {
                            actorUserId,
                            actorUsername,
                            actorIsMdmMaterial,
                        })
                    ) {
                        throw Object.assign(new Error("Forbidden: only the assigned approver or ADMIN can reject this request"), { statusCode: 403, code: "SINGLE_REQUEST_REJECT_FORBIDDEN" });
                    }

                    const rejectPatch = buildStepRejectPatch({
                        activeStep,
                        reason,
                    });

                    await updateSingleRequestStepRow(client, activeStep.id, {
                        ...rejectPatch.step,
                        approver_user_id:
                            activeStep.approver_user_id ?? actorUserId ?? null,
                    });
                    await updateSingleRequestColumns(
                        client,
                        requestId,
                        rejectPatch.header
                    );
                    await insertRequestComment(client, {
                        requestKind: REQUEST_COMMENT_KINDS.SINGLE,
                        requestId,
                        eventType: REQUEST_COMMENT_EVENTS.REJECT,
                        stage: stepLabel(activeStep),
                        actorUserId,
                        comment: rejectPatch.step.remark,
                    });
                    await client.query("COMMIT");

                    return {
                        request_id: Number(requestId),
                        stage: stepLabel(activeStep),
                        status: rejectPatch.header.status,
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            console.error("Error rejecting single request by admin:", error);
            throw error;
        }
    },

    // SAP rejected the request (sap_push_status='ERROR'). Send it back to the
    // MDM stage. mode "requester" (default): reopen as a rework — the requester
    // reopens the Master Data step directly (WAITING, last grabber preserved)
    // so the MDM user edits the data in the approval dialog and re-approves.
    // Only an active MDM_MATERIAL user (or ADMIN) may do this — requesters and
    // manual approvers cannot resubmit. Re-approval sets sap_push_status back
    // to 'PENDING' and the inline push re-stages the row (idempotent
    // DELETE+INSERT -> fresh FLAG='I' with the corrected data). The manual
    // approvers are NOT re-run — only the Master Data (MDM) stage reopens.
    requestSapErrorRework: async ({ requestId, actorUserId, actorUsername }) => {
        try {
            return await DBClientWrapper(async client => {
                await client.query("BEGIN");
                try {
                    const snapshot =
                        await getLockedSingleRequestApprovalSnapshot(
                            client,
                            requestId
                        );

                    if (
                        String(snapshot.sap_push_status || "").toUpperCase() !==
                        "ERROR"
                    ) {
                        throw Object.assign(
                            new Error(
                                "Only a request rejected by SAP can be resubmitted"
                            ),
                            {
                                statusCode: 409,
                                code: "SINGLE_REQUEST_SAP_RETRY_CONFLICT",
                            }
                        );
                    }

                    const actorIsMdmMaterial = await isActorMdmMaterialUser(
                        client,
                        actorUserId
                    );
                    if (
                        !actorIsMdmMaterial &&
                        !isAdminMaterialApprover(actorUsername)
                    ) {
                        throw Object.assign(
                            new Error(
                                "Forbidden: only an active MDM_MATERIAL user or ADMIN can resubmit this request"
                            ),
                            {
                                statusCode: 403,
                                code: "SINGLE_REQUEST_SAP_RETRY_FORBIDDEN",
                            }
                        );
                    }

                    const steps = await loadSingleRequestSteps(
                        client,
                        requestId,
                        { forUpdate: true }
                    );
                    const mdmStep = steps.find(
                        step => stepKindOf(step) === STEP_KINDS.MDM
                    );
                    if (!mdmStep) {
                        throw Object.assign(
                            new Error(
                                "Master Data (MDM) stage not found for this request"
                            ),
                            {
                                statusCode: 409,
                                code: "SINGLE_REQUEST_SAP_RETRY_NO_MDM",
                            }
                        );
                    }

                    // Reopen the Master Data step in place: WAITING with the
                    // last grabber's approver_user_id untouched, request back
                    // to Submit so the MDM user can edit + re-approve. The
                    // re-approval resets the staging row to freshly-submitted
                    // state (PENDING -> push -> FLAG='I').
                    await updateSingleRequestStepRow(client, mdmStep.id, {
                        status: "WAITING",
                        acted_at: null,
                        remark: null,
                    });
                    await updateSingleRequestColumns(client, requestId, {
                        status: "Submit",
                        assigned_to: stepLabel(mdmStep),
                        sap_push_status: null,
                        sap_error_msg: null,
                    });

                    await client.query("COMMIT");
                    return {
                        request_id: Number(requestId),
                        stage: stepLabel(mdmStep),
                        status: "Submit",
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            console.error("Error starting SAP-error rework:", error);
            throw error;
        }
    },

    saveSingleRequestRework: async ({
        requestId,
        actorUserId,
        actorUsername,
        editedRequest,
        comment = null,
        attachments = null,
    }) => {
        const savedFiles = [];
        const removedFilePaths = [];
        const normalizedEditedRequest = { ...(editedRequest || {}) };

        try {
            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    const snapshot =
                        await getLockedSingleRequestApprovalSnapshot(
                            client,
                            requestId
                        );

                    if (snapshot.status !== "Rework") {
                        throw Object.assign(new Error("Single request rework can only be saved while status is Rework"), { statusCode: 409, code: "SINGLE_REQUEST_REWORK_SAVE_CONFLICT" });
                    }

                    if (!snapshot.rework_stage) {
                        throw Object.assign(new Error("Single request rework stage is missing"), { statusCode: 409, code: "SINGLE_REQUEST_REWORK_STAGE_MISSING" });
                    }

                    if (
                        !canActorReviseSingleRequest({
                            request: snapshot,
                            actorUserId,
                            actorUsername,
                        })
                    ) {
                        throw Object.assign(new Error("Forbidden: only requester or ADMIN can revise this request"), { statusCode: 403, code: "SINGLE_REQUEST_REVISE_FORBIDDEN" });
                    }

                    // The requester answering a rework: required regardless of
                    // ticket type, so a single Create resubmit is gated the
                    // same as Change/Extend. Whitespace-only is rejected here,
                    // same as every rework/reject reason.
                    const safeComment = assertRequiredActionReason(
                        comment,
                        "resubmit",
                        "comment"
                    );

                    // Lazy require avoids a module-load cycle (MaterialTemplateModel
                    // re-exports template helpers from this service).
                    const MaterialTemplate = require("../models/MaterialTemplateModel");
                    const editablePatch =
                        await prepareSingleRequestApprovalEditPatch({
                            snapshot,
                            editedRequest: normalizedEditedRequest,
                            allowMaterialGroupChange: true,
                            getSubGroupById: module.exports.getSubGroupById,
                            validateMaterialRequestTemplate:
                                MaterialTemplate.validateMaterialRequestTemplate,
                        });
                    // Step model: resolve the reworked step by its stored label
                    // and reset it to WAITING so the same stage re-opens.
                    const reworkSteps = await loadSingleRequestSteps(
                        client,
                        requestId,
                        { forUpdate: true }
                    );
                    const reworkStep = findStepByLabel(
                        reworkSteps,
                        snapshot.rework_stage
                    );

                    if (!reworkStep) {
                        throw Object.assign(new Error("Single request rework stage is missing"), { statusCode: 409, code: "SINGLE_REQUEST_REWORK_STAGE_MISSING" });
                    }

                    const revisedPatch = {
                        status: "Submit",
                        assigned_to: stepLabel(reworkStep),
                    };
                    const attachmentInstructions =
                        normalizeAttachmentInstructions(attachments);
                    const ticketType = normalizeSingleRequestTicketType(
                        snapshot.ticket_type
                    );

                    assertUploadsCameFromThisRequest(
                        attachmentInstructions?.newAttachments
                    );
                    assertAttachmentsSupportedForTicketType(
                        ticketType,
                        attachmentInstructions
                    );

                    if (ticketType === SINGLE_REQUEST_TICKET_TYPES.EXTEND) {
                        const nextPlantCode = String(
                            editablePatch.plant_code ??
                                snapshot.plant_code ??
                                ""
                        ).trim();
                        const nextSlocCode = String(
                            editablePatch.sloc_code ??
                                snapshot.sloc_code ??
                                ""
                        ).trim();
                        const nextReason = String(
                            editablePatch.change_extend_reason ??
                                snapshot.change_extend_reason ??
                                ""
                        ).trim();

                        if (!nextPlantCode || !nextSlocCode || !nextReason) {
                            throw Object.assign(new Error("Plant, storage location, and change or extend reason are required"), { statusCode: 400, code: "SINGLE_REQUEST_EXTEND_REWORK_REQUIRED_FIELDS_MISSING" });
                        }
                    }

                    if (
                        normalizeSingleRequestTicketType(ticketType) ===
                            SINGLE_REQUEST_TICKET_TYPES.CREATE &&
                        Object.keys(editablePatch).length > 0
                    ) {
                        try {
                            await client.query(
                                `INSERT INTO mat_single_request_edit_history (
                                    request_id,
                                    request_no,
                                    approval_stage,
                                    approved_by_user_id,
                                    approve_remark,
                                    approved_at,
                                    material_group_id,
                                    material_sub_group_id,
                                    plant_code,
                                    sloc_code,
                                    material_description,
                                    base_uom,
                                    long_text_1,
                                    long_text_2,
                                    long_text_3,
                                    template_payload,
                                    created_by,
                                    created_at
                                ) VALUES (
                                    $1, $2, 'Requestor', $3, $4, NOW(), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16
                                )`,
                                [
                                    snapshot.request_id,
                                    snapshot.request_no,
                                    actorUserId ?? null,
                                    null,
                                    snapshot.material_group_id ?? null,
                                    snapshot.material_sub_group_id ?? null,
                                    snapshot.plant_code ?? null,
                                    snapshot.sloc_code ?? null,
                                    snapshot.material_description ?? null,
                                    snapshot.base_uom ?? null,
                                    snapshot.long_text_1 ?? null,
                                    snapshot.long_text_2 ?? null,
                                    snapshot.long_text_3 ?? null,
                                    snapshot.template_payload ?? null,
                                    snapshot.created_by ?? null,
                                    snapshot.created_at ?? null,
                                ]
                            );
                        } catch (historyError) {
                            if (
                                isMissingSingleRequestEditHistoryTableError(
                                    historyError
                                )
                            ) {
                                console.warn(
                                    `mat_single_request_edit_history is missing; skipping edit history insert for request ${requestId}`
                                );
                            } else {
                                throw historyError;
                            }
                        }
                    }

                    // Reopen the reworked step (WAITING) and clear its action.
                    await updateSingleRequestStepRow(client, reworkStep.id, {
                        status: "WAITING",
                        acted_at: null,
                        remark: null,
                    });

                    await updateSingleRequestColumns(client, requestId, {
                        ...editablePatch,
                        ...revisedPatch,
                        rework_stage: snapshot.rework_stage,
                        rework_by_user_id: snapshot.rework_by_user_id ?? null,
                        rework_reason: snapshot.rework_reason ?? null,
                    });

                    if (attachmentInstructions) {
                        const existingAttachments =
                            await getSingleRequestAttachments(client, requestId);
                        const { removedAttachments, newAttachments } =
                            resolveAttachmentChangeSet({
                                existingAttachments,
                                attachmentInstructions,
                                maxAttachments: SINGLE_REQUEST_MAX_ATTACHMENTS,
                                limitErrorCode:
                                    "SINGLE_REQUEST_ATTACHMENT_LIMIT_EXCEEDED",
                            });

                        const attachmentCreatedAt = snapshot.created_at
                            ? new Date(snapshot.created_at)
                            : new Date();

                        await applySingleRequestAttachmentChange(client, {
                            requestId,
                            removedAttachments,
                            newAttachments,
                            requestNo: snapshot.request_no,
                            createdAt: attachmentCreatedAt,
                            uploadedBy: actorUsername ?? null,
                        });
                        removedFilePaths.push(
                            ...removedAttachments.map(
                                attachment => attachment.file_path
                            )
                        );

                        savedFiles.push(
                            ...persistSingleRequestAttachmentFiles(
                                requestId,
                                snapshot.request_no,
                                newAttachments,
                                attachmentCreatedAt
                            )
                        );
                    }

                    // The requester answering a rework. The comment is required
                    // regardless of ticket type — see assertRequiredActionReason
                    // above for the gate.
                    //
                    // A REWRITTEN Change/Extend reason is recorded alongside the
                    // comment, not instead of it: the reason says why the change
                    // is wanted, the comment says what the requester fixed. Only
                    // a rewritten one is carried — an unchanged reason still
                    // holds the text the submit event already recorded, and
                    // repeating it on every revise would bury the thread.
                    const rewrittenChangeExtendReason =
                        editablePatch.change_extend_reason ?? null;

                    await insertRequestComment(client, {
                        requestKind: REQUEST_COMMENT_KINDS.SINGLE,
                        requestId,
                        eventType: REQUEST_COMMENT_EVENTS.RESUBMIT,
                        actorUserId,
                        comment: appendCommentNote(
                            safeComment,
                            rewrittenChangeExtendReason
                        ),
                    });
                    await client.query("COMMIT");
                    deleteSingleRequestStoredFiles(removedFilePaths);

                    return {
                        request_id: Number(requestId),
                        stage: snapshot.rework_stage,
                        status: revisedPatch.status,
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
                });
        } catch (error) {
            for (const savedFile of savedFiles) {
                if (fs.existsSync(savedFile)) {
                    fs.unlinkSync(savedFile);
                }
            }

            console.error("Error saving single request rework:", error);
            throw error;
        }
    },

    getAdministratorApproverMasters: async ({ page, limit, search } = {}) => {
        return DBClientWrapper(async client => {
            const result = await client.query(GET_ADMINISTRATOR_APPROVER_MASTERS_QUERY);
            let rows = result.rows.map(row => {
                const rawManualApprovers = Array.isArray(row.manual_approvers)
                    ? row.manual_approvers
                    : typeof row.manual_approvers === "string"
                      ? JSON.parse(row.manual_approvers || "[]")
                      : [];

                return {
                    requester_user_id: row.requester_user_id,
                    requester_username: row.requester_username,
                    requester_fullname: row.requester_fullname,
                    requester_email: row.requester_email,
                    manualApprovers: rawManualApprovers.map(entry => ({
                        level: entry.level,
                        approverUserId: entry.approver_user_id,
                        approverName: entry.approver_name,
                        approverUsername: entry.approver_username,
                        approverEmail: entry.approver_email,
                    })),
                    is_locked: false,
                };
            });

            // Optional backend search across requester name / username / email.
            const term = typeof search === "string" ? search.trim().toLowerCase() : "";
            if (term) {
                rows = rows.filter(r =>
                    [r.requester_username, r.requester_fullname, r.requester_email].some(
                        value => String(value ?? "").toLowerCase().includes(term)
                    )
                );
            }

            const total = rows.length;

            // Optional pagination — applied only when both page & limit are valid
            // positives; otherwise the full (filtered) list is returned so existing
            // callers that pass no params are unaffected.
            const pageNum = Number.parseInt(page, 10);
            const limitNum = Number.parseInt(limit, 10);
            const paginate =
                Number.isInteger(pageNum) &&
                pageNum > 0 &&
                Number.isInteger(limitNum) &&
                limitNum > 0;

            const data = paginate
                ? rows.slice((pageNum - 1) * limitNum, (pageNum - 1) * limitNum + limitNum)
                : rows;

            return {
                count: total,
                data,
                ...(paginate
                    ? { page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) }
                    : {}),
            };
        });
    },

    // --- Dynamic approver chain (mat_approvers_matrix_level) ---
    // Ordered MANUAL approver levels per requester. The Master Data (MDM) stage is
    // appended at runtime as the final stage and never stored here.
    getRequesterApproverChain: async requesterUserId =>
        DBClientWrapper(async client => {
            const result = await client.query(
                `SELECT l.level,
                        l.approver_user_id,
                        COALESCE(au.fullname, au.username, l.approver_user_id) AS approver_name,
                        au.username AS approver_username,
                        au.email AS approver_email
                   FROM mat_approvers_matrix_level l
                   LEFT JOIN ${MATERIAL_PEOPLE_SQL} au ON au.user_id = l.approver_user_id
                  WHERE l.requester_user_id = $1
                  ORDER BY l.level`,
                [requesterUserId]
            );
            return result.rows.map(row => ({
                level: row.level,
                approverUserId: row.approver_user_id,
                approverName: row.approver_name,
                approverUsername: row.approver_username,
                approverEmail: row.approver_email,
            }));
        }),

    // Whole-list save of a requester's ordered manual chain (levels renumbered 1..N).
    saveRequesterApproverChain: async ({
        requesterUserId,
        manualApproverIds = [],
        actorUsername = null,
    }) => {
        const ids = (Array.isArray(manualApproverIds) ? manualApproverIds : [])
            .map(value => (value == null ? "" : String(value).trim()))
            .filter(Boolean);
        if (!requesterUserId) {
            const error = new Error("requesterUserId is required.");
            error.statusCode = 400;
            throw error;
        }
        if (ids.length < 1) {
            const error = new Error("At least one manual approver is required.");
            error.statusCode = 400;
            throw error;
        }
        if (new Set(ids).size !== ids.length) {
            const error = new Error("Approvers must be distinct.");
            error.statusCode = 400;
            throw error;
        }
        return DBClientWrapper(async client => {
            try {
                await client.query("BEGIN");
                await client.query(
                    `DELETE FROM mat_approvers_matrix_level WHERE requester_user_id = $1`,
                    [requesterUserId]
                );
                for (let index = 0; index < ids.length; index += 1) {
                    await client.query(
                        `INSERT INTO mat_approvers_matrix_level
                             (requester_user_id, level, approver_user_id, created_by, updated_by)
                         VALUES ($1, $2, $3, $4, $4)`,
                        [requesterUserId, index + 1, ids[index], actorUsername]
                    );
                }
                await client.query("COMMIT");
            } catch (error) {
                await client.query("ROLLBACK");
                throw error;
            }
            return module.exports.getRequesterApproverChain(requesterUserId);
        });
    },

    getMassRequestApprovalInbox: async (actorUserId, actorUsername, scope) => {
        try {
            return await DBClientWrapper(async client => {
                const result = await runMassRequestApprovalInboxQuery(client);
                const actorIsMdmMaterial = await isActorMdmMaterialUser(
                    client,
                    actorUserId
                );

                return applyMassStepInboxVisibility(result.rows, {
                    actorUserId,
                    actorUsername,
                    actorIsMdmMaterial,
                    scope,
                });
            });
        } catch (error) {
            console.error(
                "Error fetching mass request approval inbox:",
                error
            );
            throw error;
        }
    },

    // Approve the cohort waiting at the actor's step (resolveMassActionCohort):
    // through the manual stages that is the whole batch; at Master Data, every
    // item still waiting there. Master Data's per-item decisions go through
    // decideMassRequest instead.
    approveMassRequest: async ({
        massRequestId,
        actorUserId,
        actorUsername,
        remark,
        items,
        finalCodeSuffixes,
    }) => {
        const savedFiles = [];
        const removedFilePaths = [];

        try {
            const result = await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    await lockMassRequestAnchor(client, massRequestId);
                    const batchItems = await loadMassBatchState(
                        client,
                        massRequestId,
                        { forUpdate: true }
                    );
                    const actor = await resolveMassActor(client, batchItems, {
                        actorUserId,
                        actorUsername,
                    });
                    const cohort = resolveMassActionCohort({
                        items: batchItems,
                        actor,
                        errors: MASS_ACTION_ERRORS.approve,
                    });
                    const cohortItemIds = cohort.map(item => item.id);

                    // Item edits and staged per-item attachment changes ride
                    // with the approval in the same transaction, for the items
                    // it moves only. mat_mass_request_attachment is keyed by
                    // item_id, so each item's add/remove and count limit is
                    // resolved independently.
                    assertMassItemPayloadWithin(items, batchItems, {
                        editableItemIds: cohortItemIds,
                    });
                    await applyMassItemFieldEdits(
                        client,
                        massRequestId,
                        filterMassItemPayload(items, batchItems, cohortItemIds)
                    );
                    const attachments = await applyMassCohortAttachmentChanges(
                        client,
                        {
                            massRequestId,
                            batchItems,
                            items,
                            allowedItemIds: cohortItemIds,
                            uploadedBy: actorUsername ?? null,
                        }
                    );
                    savedFiles.push(...attachments.savedFiles);
                    removedFilePaths.push(...attachments.removedFilePaths);

                    const approval = await applyMassApproval(client, {
                        massRequestId,
                        batchItems,
                        cohort,
                        actorUserId,
                        remark,
                        finalCodeSuffixes,
                        attachmentNote: attachments.attachmentNote,
                    });

                    await client.query("COMMIT");
                    deleteSingleRequestStoredFiles(removedFilePaths);

                    return {
                        mass_request_id: Number(massRequestId),
                        ...approval,
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });

            await pushCompletedMassItemsToSap(
                massRequestId,
                result?.completed_count
            );

            return result;
        } catch (error) {
            for (const savedFile of savedFiles) {
                if (fs.existsSync(savedFile)) {
                    fs.unlinkSync(savedFile);
                }
            }

            console.error("Error approving mass request:", error);
            throw error;
        }
    },

    // Rework the cohort waiting at the actor's step (see approveMassRequest).
    // Three modes, see applyMassRework: back to the
    // requester (no `newApprovers`), Master Data replacing the cohort's MANUAL
    // chain (`newApprovers`), or a correspondence-only mail (`newApprovers` +
    // `notifyVia` EMAIL with the editable `emailSubject` / `emailBody` the
    // dialog prefilled from getMassRequestReworkEmailTemplate). No
    // `reworkToLevel` here — mass rework never gained the rewind.
    requestMassRequestRework: async ({
        massRequestId,
        actorUserId,
        actorUsername,
        reason,
        newApprovers = null,
        notifyVia = null,
        emailSubject = null,
        emailBody = null,
        emailAttachments = null,
        items = null,
    }) => {
        const savedFiles = [];
        const removedFilePaths = [];

        try {
            // Pure body-shape checks: settle them before a transaction is
            // opened rather than BEGIN/ROLLBACK for a malformed request.
            const notifyChannel = normalizeReworkNotifyVia(
                notifyVia,
                "MASS_REQUEST"
            );
            const mailContent = assertReworkEmailContent(
                notifyChannel,
                { emailSubject, emailBody, emailAttachments },
                "MASS_REQUEST"
            );

            const outcome = await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    const anchor = await lockMassRequestAnchor(
                        client,
                        massRequestId
                    );
                    const batchItems = await loadMassBatchState(
                        client,
                        massRequestId,
                        { forUpdate: true }
                    );
                    const actor = await resolveMassActor(client, batchItems, {
                        actorUserId,
                        actorUsername,
                    });
                    const cohort = resolveMassActionCohort({
                        items: batchItems,
                        actor,
                        errors: MASS_ACTION_ERRORS.rework,
                    });
                    const cohortItemIds = cohort.map(item => item.id);

                    // A rework carries staged attachment changes (it is a
                    // recorded action, so a change made here has a reason
                    // attached) but never writes field edits. Applied ahead of
                    // every mode — the email-only one commits past here too.
                    assertMassItemPayloadWithin(items, batchItems, {
                        editableItemIds: cohortItemIds,
                    });
                    const attachments = await applyMassCohortAttachmentChanges(
                        client,
                        {
                            massRequestId,
                            batchItems,
                            items,
                            allowedItemIds: cohortItemIds,
                            uploadedBy: actorUsername ?? null,
                        }
                    );
                    savedFiles.push(...attachments.savedFiles);
                    removedFilePaths.push(...attachments.removedFilePaths);

                    const rework = await applyMassRework(client, {
                        massRequestId,
                        batchItems,
                        cohort,
                        actorUserId,
                        requesterUserId: anchor.created_by,
                        reason,
                        newApprovers,
                        mailContent,
                        attachmentNote: attachments.attachmentNote,
                    });

                    await client.query("COMMIT");
                    deleteSingleRequestStoredFiles(removedFilePaths);

                    // Post-commit on purpose (see buildReworkNotifyResult).
                    const notify = await notifyMassRework(client, {
                        massRequestId,
                        anchor,
                        rework,
                        notifyChannel,
                        mailContent,
                        actorUserId,
                    });

                    return { rework, notify };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });

            const { rework, notify } = outcome;

            return {
                mass_request_id: Number(massRequestId),
                stage: rework.stage,
                status: rework.status,
                assigned_to: rework.assigned_to,
                item_ids: rework.item_ids,
                updated_count: rework.updated_count,
                notify,
                ...(rework.mode === "EMAIL" ? { emailOnly: true } : {}),
            };
        } catch (error) {
            for (const savedFile of savedFiles) {
                if (fs.existsSync(savedFile)) {
                    fs.unlinkSync(savedFile);
                }
            }

            console.error("Error requesting mass request rework:", error);
            throw error;
        }
    },

    // Reject the cohort waiting at the actor's step (see approveMassRequest).
    // Reject discards staged attachment changes.
    rejectMassRequestByAdmin: async ({
        massRequestId,
        actorUserId,
        actorUsername,
        reason,
    }) => {
        try {
            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    await lockMassRequestAnchor(client, massRequestId);
                    const batchItems = await loadMassBatchState(
                        client,
                        massRequestId,
                        { forUpdate: true }
                    );
                    const actor = await resolveMassActor(client, batchItems, {
                        actorUserId,
                        actorUsername,
                    });
                    const cohort = resolveMassActionCohort({
                        items: batchItems,
                        actor,
                        errors: MASS_ACTION_ERRORS.reject,
                    });

                    const rejection = await applyMassReject(client, {
                        massRequestId,
                        batchItems,
                        cohort,
                        actorUserId,
                        reason,
                    });

                    await client.query("COMMIT");

                    return {
                        mass_request_id: Number(massRequestId),
                        ...rejection,
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            console.error("Error rejecting mass request:", error);
            throw error;
        }
    },

    /**
     * Master Data's per-item decisions on a batch, in one transaction.
     *
     * Every item waiting at Master Data must get exactly one decision; each
     * group then follows its own flow, exactly as if the whole batch had taken
     * that action: APPROVE composes the item's final code and (being the last
     * step) completes it for the SAP push, REWORK goes to the requester / a
     * replaced chain / a correspondence-only mail, REJECT cancels it.
     *
     * @param {object} opts
     * @param {Array<{itemId, action}>} opts.decisions APPROVE | REWORK | REJECT
     * @param {string} [opts.remark]            approve remark
     * @param {object} [opts.finalCodeSuffixes] running number per APPROVE item id
     * @param {string} [opts.reworkReason]      required with any REWORK
     * @param {Array}  [opts.newApprovers]      rework to a replaced chain / mail
     * @param {string} [opts.notifyVia]         APP | EMAIL (rework)
     * @param {string} [opts.emailSubject]      EMAIL rework mail
     * @param {string} [opts.emailBody]         EMAIL rework mail
     * @param {string} [opts.rejectReason]      required with any REJECT
     * @param {Array}  [opts.items]             field edits (APPROVE items) and
     *                                          attachment changes (APPROVE and
     *                                          REWORK items)
     */
    decideMassRequest: async ({
        massRequestId,
        actorUserId,
        actorUsername,
        decisions,
        remark = null,
        finalCodeSuffixes = null,
        reworkReason = null,
        newApprovers = null,
        notifyVia = null,
        emailSubject = null,
        emailBody = null,
        emailAttachments = null,
        rejectReason = null,
        items = null,
    }) => {
        const savedFiles = [];
        const removedFilePaths = [];

        try {
            // Pure body-shape checks before any transaction.
            const { decisions: normalizedDecisions, byAction } =
                normalizeMassDecisions(decisions);
            const hasRework = byAction.REWORK.length > 0;
            const hasReject = byAction.REJECT.length > 0;
            const notifyChannel = hasRework
                ? normalizeReworkNotifyVia(notifyVia, "MASS_REQUEST")
                : REWORK_NOTIFY_CHANNELS.APP;
            const mailContent = hasRework
                ? assertReworkEmailContent(
                      notifyChannel,
                      { emailSubject, emailBody, emailAttachments },
                      "MASS_REQUEST"
                  )
                : null;
            if (hasReject) {
                assertRequiredActionReason(rejectReason, "reject");
            }

            const outcome = await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    const anchor = await lockMassRequestAnchor(
                        client,
                        massRequestId
                    );
                    const batchItems = await loadMassBatchState(
                        client,
                        massRequestId,
                        { forUpdate: true }
                    );
                    const actor = await resolveMassActor(client, batchItems, {
                        actorUserId,
                        actorUsername,
                    });
                    // Every decided item must be the actor's to act on and on
                    // one lane; that lane must be Master Data.
                    const decided = resolveMassActionCohort({
                        items: batchItems,
                        itemIds: normalizedDecisions.map(entry => entry.itemId),
                        actor,
                        errors: MASS_ACTION_ERRORS.decide,
                    });

                    if (stepKindOf(decided[0].activeStep) !== STEP_KINDS.MDM) {
                        throw buildMassActionError(
                            "Per-item decisions are only available at the Master Data stage",
                            "MASS_REQUEST_DECIDE_NOT_MASTER_DATA",
                            409
                        );
                    }

                    // ...and every item waiting at Master Data must be decided:
                    // one submit resolves the whole stage.
                    const decidedIds = new Set(
                        decided.map(item => String(item.id))
                    );
                    const undecided = batchItems.filter(
                        item =>
                            isMassItemInFlight(item) &&
                            stepKindOf(item.activeStep) === STEP_KINDS.MDM &&
                            !decidedIds.has(String(item.id))
                    );
                    if (undecided.length > 0) {
                        throw buildMassDecisionError(
                            `Choose Approve, Rework or Reject for item ${undecided
                                .map(item => item.item_no)
                                .join(", ")}`,
                            "MASS_REQUEST_DECISIONS_INCOMPLETE"
                        );
                    }

                    const cohortFor = action => {
                        const ids = new Set(byAction[action]);
                        return decided.filter(item => ids.has(String(item.id)));
                    };
                    const approveCohort = cohortFor(MASS_DECISION_ACTIONS.APPROVE);
                    const reworkCohort = cohortFor(MASS_DECISION_ACTIONS.REWORK);
                    const rejectCohort = cohortFor(MASS_DECISION_ACTIONS.REJECT);
                    const approveIds = approveCohort.map(item => item.id);
                    const reworkIds = reworkCohort.map(item => item.id);

                    // Same carry rules as the whole-batch actions: approve takes
                    // edits and attachments, rework attachments only, reject
                    // neither.
                    assertMassItemPayloadWithin(items, batchItems, {
                        editableItemIds: approveIds,
                        attachableItemIds: [...approveIds, ...reworkIds],
                    });
                    await applyMassItemFieldEdits(
                        client,
                        massRequestId,
                        filterMassItemPayload(items, batchItems, approveIds)
                    );

                    const applyAttachmentsFor = async allowedItemIds => {
                        const attachments =
                            await applyMassCohortAttachmentChanges(client, {
                                massRequestId,
                                batchItems,
                                items,
                                allowedItemIds,
                                uploadedBy: actorUsername ?? null,
                            });
                        savedFiles.push(...attachments.savedFiles);
                        removedFilePaths.push(...attachments.removedFilePaths);
                        return attachments.attachmentNote;
                    };

                    const rejected =
                        rejectCohort.length > 0
                            ? await applyMassReject(client, {
                                  massRequestId,
                                  batchItems,
                                  cohort: rejectCohort,
                                  actorUserId,
                                  reason: rejectReason,
                              })
                            : null;

                    const reworked =
                        reworkCohort.length > 0
                            ? await applyMassRework(client, {
                                  massRequestId,
                                  batchItems,
                                  cohort: reworkCohort,
                                  actorUserId,
                                  requesterUserId: anchor.created_by,
                                  reason: reworkReason,
                                  newApprovers,
                                  mailContent,
                                  attachmentNote:
                                      await applyAttachmentsFor(reworkIds),
                              })
                            : null;

                    const approved =
                        approveCohort.length > 0
                            ? await applyMassApproval(client, {
                                  massRequestId,
                                  batchItems,
                                  cohort: approveCohort,
                                  actorUserId,
                                  remark,
                                  finalCodeSuffixes,
                                  attachmentNote:
                                      await applyAttachmentsFor(approveIds),
                              })
                            : null;

                    await client.query("COMMIT");
                    deleteSingleRequestStoredFiles(removedFilePaths);

                    // Post-commit on purpose (see buildReworkNotifyResult).
                    const notify = reworked
                        ? await notifyMassRework(client, {
                              massRequestId,
                              anchor,
                              rework: reworked,
                              notifyChannel,
                              mailContent,
                              actorUserId,
                          })
                        : null;

                    return { approved, reworked, rejected, notify };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });

            const { approved, reworked, rejected, notify } = outcome;

            await pushCompletedMassItemsToSap(
                massRequestId,
                approved?.completed_count
            );

            return {
                mass_request_id: Number(massRequestId),
                approved,
                reworked: reworked
                    ? {
                          stage: reworked.stage,
                          mode: reworked.mode,
                          status: reworked.status,
                          assigned_to: reworked.assigned_to,
                          item_ids: reworked.item_ids,
                          updated_count: reworked.updated_count,
                      }
                    : null,
                rejected,
                final_codes: approved?.final_codes ?? [],
                notify,
                ...(reworked?.mode === "EMAIL" ? { emailOnly: true } : {}),
            };
        } catch (error) {
            for (const savedFile of savedFiles) {
                if (fs.existsSync(savedFile)) {
                    fs.unlinkSync(savedFile);
                }
            }

            console.error("Error deciding mass request items:", error);
            throw error;
        }
    },

    // SAP rejected one or more items of the batch (item sap_push_status =
    // 'ERROR'). Mirror of the single-request requestSapErrorRework, per item:
    // only the errored items reopen their Master Data step (the MDM approver
    // edits those rows in the approval dialog and re-approves them;
    // re-approval recomposes their final codes, sets them back to PENDING and
    // the inline push re-stages them — idempotent DELETE+INSERT, fresh
    // FLAG='I'). Items SAP accepted stay DONE. Only an active MDM_MATERIAL user
    // (or ADMIN) may do this, and the manual approvers are NOT re-run.
    requestMassSapErrorRework: async ({
        massRequestId,
        actorUserId,
        actorUsername,
    }) => {
        try {
            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    // Lock the batch on its first item — the same anchor row
                    // approveMassRequest takes — so a concurrent approve or a
                    // second resubmit cannot interleave between this check and
                    // the reopen below. This is also the existence probe: the
                    // error-count aggregate that follows can NOT serve as one,
                    // because an ungrouped COUNT always returns exactly one row
                    // (a missing batch would read as "0 errors" -> 409 instead
                    // of 404).
                    const lockResult = await client.query(
                        `SELECT i.id
                         FROM mat_mass_request_item i
                         WHERE i.mass_request_id = $1
                         ORDER BY i.item_no ASC
                         LIMIT 1
                         FOR UPDATE OF i`,
                        [massRequestId]
                    );

                    if (lockResult.rows.length === 0) {
                        throw Object.assign(
                            new Error("Mass request not found"),
                            { statusCode: 404, code: "MASS_REQUEST_NOT_FOUND" }
                        );
                    }

                    const errorCountResult = await client.query(
                        `SELECT COUNT(*) AS error_count
                         FROM mat_mass_request_item i
                         WHERE i.mass_request_id = $1
                           AND UPPER(COALESCE(i.sap_push_status, '')) = 'ERROR'`,
                        [massRequestId]
                    );

                    if (
                        Number(errorCountResult.rows[0].error_count || 0) === 0
                    ) {
                        throw Object.assign(
                            new Error(
                                "Only a mass request with items rejected by SAP can be resubmitted"
                            ),
                            {
                                statusCode: 409,
                                code: "MASS_REQUEST_SAP_RETRY_CONFLICT",
                            }
                        );
                    }

                    const actorIsMdmMaterial = await isActorMdmMaterialUser(
                        client,
                        actorUserId
                    );
                    if (
                        !actorIsMdmMaterial &&
                        !isAdminMaterialApprover(actorUsername)
                    ) {
                        throw Object.assign(
                            new Error(
                                "Forbidden: only an active MDM_MATERIAL user or ADMIN can resubmit this mass request"
                            ),
                            {
                                statusCode: 403,
                                code: "MASS_REQUEST_SAP_RETRY_FORBIDDEN",
                            }
                        );
                    }

                    const errorItems = (
                        await loadMassBatchState(client, massRequestId, {
                            forUpdate: true,
                        })
                    ).filter(
                        item =>
                            normalizeMassItemStatus(item.sap_push_status) ===
                            "ERROR"
                    );
                    const mdmSteps = errorItems.map(item =>
                        item.steps.find(
                            step => stepKindOf(step) === STEP_KINDS.MDM
                        )
                    );
                    if (mdmSteps.length === 0 || mdmSteps.some(step => !step)) {
                        throw Object.assign(
                            new Error(
                                "Master Data (MDM) stage not found for this mass request"
                            ),
                            {
                                statusCode: 409,
                                code: "MASS_REQUEST_SAP_RETRY_NO_MDM",
                            }
                        );
                    }

                    // Reopen the Master Data step in place on each errored item:
                    // WAITING with the last grabber's approver_user_id
                    // untouched, the item back to Submit. final_code is left
                    // as-is — the re-approval overwrites it with the newly
                    // entered running number.
                    await updateMassItemStepRowsById(
                        client,
                        mdmSteps.map(step => step.id),
                        { status: "WAITING", acted_at: null, remark: null }
                    );
                    const updateResult = await client.query(
                        `UPDATE mat_mass_request_item
                         SET status = 'Submit',
                             assigned_to = $2,
                             sap_push_status = NULL,
                             sap_error_msg = NULL,
                             updated_at = NOW()
                         WHERE mass_request_id = $1
                           AND id = ANY($3::bigint[])
                         RETURNING id`,
                        [
                            massRequestId,
                            stepLabel(mdmSteps[0]),
                            errorItems.map(item => item.id),
                        ]
                    );

                    await client.query("COMMIT");

                    return {
                        mass_request_id: Number(massRequestId),
                        stage: stepLabel(mdmSteps[0]),
                        status: "Submit",
                        item_ids: errorItems.map(item => item.id),
                        updated_count: updateResult.rowCount,
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            console.error("Error starting mass SAP-error rework:", error);
            throw error;
        }
    },

    getMassRequestItems: async massRequestId => {
        try {
            return await DBClientWrapper(async client => {
                const result = await client.query(
                    `SELECT
                        i.id,
                        i.item_no,
                        i.request_no,
                        i.ticket_type,
                        i.material_group,
                        i.material_sub_group,
                        i.material_description,
                        i.base_uom AS uom,
                        i.plant_code,
                        i.sloc_code,
                        i.po_text,
                        i.spesifikasi_tambahan,
                        i.status,
                        i.assigned_to,
                        i.final_code,
                        i.sap_push_status,
                        i.sap_pushed_at,
                        i.sap_error_msg,
                        i.created_by AS requester_user_id,
                        COALESCE(u.username, i.created_by) AS created_by,
                        u.fullname AS requester_fullname,
                        u.email AS requester_email,
                        COALESCE(item_steps.approval_steps, '[]'::jsonb) AS approval_steps,
                        item_steps.active_step,
                        -- The reviewer dialog stages attachment changes against
                        -- what the item already has, so it needs the existing
                        -- rows, not just a count.
                        COALESCE(item_attachments.attachments, '[]'::jsonb) AS attachments
                    FROM mat_mass_request_item i
                    LEFT JOIN ${MATERIAL_PEOPLE_SQL} u ON u.user_id = i.created_by
                    LEFT JOIN LATERAL (
                        SELECT
                            COALESCE(
                                jsonb_agg(
                                    jsonb_build_object(
                                        'level', s.level,
                                        'kind', s.kind,
                                        'approver_user_id', s.approver_user_id,
                                        'approver_name', COALESCE(sau.fullname, sau.username, s.approver_user_id),
                                        'approver_email', sau.email,
                                        'status', s.status,
                                        'claimed_at', s.claimed_at,
                                        'acted_at', s.acted_at,
                                        'remark', s.remark
                                    )
                                    ORDER BY s.level
                                ) FILTER (WHERE s.id IS NOT NULL),
                                '[]'::jsonb
                            ) AS approval_steps,
                            (
                                SELECT to_jsonb(active.*)
                                FROM (
                                    SELECT a.level, a.kind, a.approver_user_id, a.status
                                    FROM mat_mass_request_item_approval_step a
                                    WHERE a.item_id = i.id
                                      AND UPPER(COALESCE(a.status, 'WAITING')) <> 'APPROVED'
                                    ORDER BY a.level
                                    LIMIT 1
                                ) active
                            ) AS active_step
                        FROM mat_mass_request_item_approval_step s
                        LEFT JOIN ${MATERIAL_PEOPLE_SQL} sau ON sau.user_id = s.approver_user_id
                        WHERE s.item_id = i.id
                    ) item_steps ON TRUE
                    LEFT JOIN LATERAL (
                        SELECT COALESCE(
                            jsonb_agg(
                                jsonb_build_object(
                                    'id', att.id,
                                    'file_name', att.file_name,
                                    'file_path', att.file_path,
                                    'file_type', att.file_type,
                                    'uploaded_by', att.uploaded_by
                                )
                                ORDER BY att.id
                            ),
                            '[]'::jsonb
                        ) AS attachments
                        FROM mat_mass_request_attachment att
                        WHERE att.item_id = i.id
                    ) item_attachments ON TRUE
                    WHERE i.mass_request_id = $1
                    ORDER BY i.item_no ASC`,
                    [massRequestId]
                );
                return result.rows.map(attachStepPayloadToRow);
            });
        } catch (error) {
            console.error("Error fetching mass request items:", error);
            throw error;
        }
    },

    // =====================================================================
    // Rework e-mail thread (chain replacement, notifyVia = EMAIL).
    // Two reads per request kind: the DRAFT the Master Data dialog prefills,
    // and the THREAD (mails sent + replies polled back off IMAP) the request
    // detail renders read-only.
    // =====================================================================

    /**
     * The rework mail draft for a SINGLE request.
     *
     * Composed from the request's own row through the existing list loader —
     * the Master Data dialog then edits it, so nothing here is final.
     *
     * @param {object} opts
     * @param {number|string} opts.requestId mat_single_request.id
     * @param {string} [opts.approverUserId] the approver the dialog picked, so
     *        the greeting can address him by name; optional, and an id that
     *        names no active user simply keeps the generic greeting
     * @returns {Promise<{subject: string, body: string}>}
     * @throws 404 SINGLE_REQUEST_NOT_FOUND
     */
    getSingleRequestReworkEmailTemplate: async ({
        requestId,
        approverUserId,
    }) => {
        try {
            return await DBClientWrapper(async client => {
                const result = await runSingleRequestListQuery(
                    client,
                    "r.id = $1",
                    [requestId]
                );
                const row = result.rows[0];

                if (!row) {
                    throw Object.assign(new Error("Single request not found"), {
                        statusCode: 404,
                        code: "SINGLE_REQUEST_NOT_FOUND",
                    });
                }

                const approverName = await loadReworkApproverFullname(
                    client,
                    approverUserId
                );
                const { subject, body } = buildSingleReworkEmailTemplate(row, {
                    approverName,
                });

                return { subject, body };
            });
        } catch (error) {
            console.error(
                "Error building single request rework email template:",
                error
            );
            throw error;
        }
    },

    /**
     * The rework mail draft for a MASS request (the whole batch).
     *
     * Reuses getMassRequestItems: mass rework acts on every item at once, so
     * the draft has to list every item anyway and there is no lighter read.
     *
     * @param {object} opts
     * @param {number|string} opts.massRequestId mat_mass_request.id
     * @param {string} [opts.approverUserId] the approver the dialog picked, so
     *        the greeting can address him by name; optional, and an id that
     *        names no active user simply keeps the generic greeting
     * @returns {Promise<{subject: string, body: string}>}
     * @throws 404 MASS_REQUEST_NOT_FOUND
     */
    getMassRequestReworkEmailTemplate: async ({
        massRequestId,
        approverUserId,
        itemIds = null,
    }) => {
        try {
            const items =
                await MaterialRequests.getMassRequestItems(massRequestId);

            if (!Array.isArray(items) || items.length === 0) {
                throw Object.assign(new Error("Mass request not found"), {
                    statusCode: 404,
                    code: "MASS_REQUEST_NOT_FOUND",
                });
            }

            // Master Data reworking only some items: the mail lists those, and
            // still threads on the batch's first item.
            const requestedIds = normalizeMassItemIdList(itemIds);
            const listedItems = requestedIds
                ? items.filter(item => requestedIds.includes(String(item.id)))
                : items;

            if (listedItems.length === 0) {
                throw Object.assign(
                    new Error("Item does not belong to this mass request"),
                    { statusCode: 400, code: "MASS_REQUEST_ITEM_NOT_IN_BATCH" }
                );
            }

            // Its own client, unlike the single path: the item read above owns
            // (and has already released) the only one this method holds, and a
            // request with no picked approver never asks for one at all.
            const approverName =
                String(approverUserId ?? "").trim() === ""
                    ? ""
                    : await DBClientWrapper(client =>
                          loadReworkApproverFullname(client, approverUserId)
                      );
            const { subject, body } = buildMassReworkEmailTemplate(
                listedItems,
                { approverName, anchorItem: items[0] }
            );

            return { subject, body };
        } catch (error) {
            console.error(
                "Error building mass request rework email template:",
                error
            );
            throw error;
        }
    },

    /**
     * Every rework mail sent for one request, newest first, each with its
     * replies.
     *
     * Returns [] rather than throwing when the tables are not there yet, so a
     * deployment that has not run 20260807_rework_email_thread.sql simply shows
     * no thread section (same tolerance runSingleRequestListQuery already has
     * for the rework columns).
     *
     * @param {object} opts
     * @param {'SINGLE'|'MASS'} opts.requestKind which request table
     * @param {number|string} opts.requestId the request's id
     * @returns {Promise<Array<{id:number, subject:string, body:string, toEmail:string, sendStatus:string, sentAt:Date, ccEmails:string[], attachments:Array<{name:string, path:string}>, replies:Array}>>}
     */
    getReworkEmailThread: async ({ requestKind, requestId }) => {
        try {
            return await DBClientWrapper(async client => {
                const result = await client.query(
                    `SELECT
                         e.id,
                         e.subject,
                         e.body,
                         e.to_email,
                         e.send_status,
                         e.send_error,
                         e.sent_at,
                         -- Read through to_jsonb so the query still runs before
                         -- 20261130_rework_email_cc_attachments.sql adds them.
                         to_jsonb(e)->>'cc_emails' AS cc_emails,
                         to_jsonb(e)->'attachments' AS attachments,
                         COALESCE(reply_rows.replies, '[]'::jsonb) AS replies
                     FROM mat_rework_email e
                     LEFT JOIN LATERAL (
                         SELECT jsonb_agg(
                                    jsonb_build_object(
                                        'fromEmail', rp.from_email,
                                        'senderMatches', rp.sender_matches,
                                        'receivedAt', COALESCE(rp.received_at, rp.created_at),
                                        'bodyText', rp.body_text
                                    )
                                    ORDER BY COALESCE(rp.received_at, rp.created_at), rp.id
                                ) AS replies
                         FROM mat_rework_email_reply rp
                         WHERE rp.rework_email_id = e.id
                     ) reply_rows ON TRUE
                     WHERE e.request_kind = $1
                       AND e.request_id = $2
                     ORDER BY e.sent_at DESC, e.id DESC`,
                    [requestKind, requestId]
                );

                return result.rows.map(row => ({
                    id: Number(row.id),
                    subject: row.subject,
                    body: row.body,
                    toEmail: row.to_email,
                    sendStatus: row.send_status,
                    sendError: row.send_error ?? null,
                    sentAt: row.sent_at,
                    ccEmails: String(row.cc_emails ?? "")
                        .split(",")
                        .map(email => email.trim())
                        .filter(email => email !== ""),
                    attachments: (Array.isArray(row.attachments)
                        ? row.attachments
                        : []
                    )
                        .filter(item => item && typeof item.path === "string")
                        .map(item => ({
                            name: String(item.name ?? ""),
                            path: item.path,
                        })),
                    replies: Array.isArray(row.replies) ? row.replies : [],
                }));
            });
        } catch (error) {
            if (isMissingReworkEmailTableError(error)) {
                return [];
            }

            console.error("Error fetching rework email thread:", error);
            throw error;
        }
    },

    // The whole comment thread of one request, oldest first — the order it was
    // said in, which is the order it has to be read in. The actor's name is
    // resolved here rather than stored, so a renamed user reads correctly
    // everywhere at once; the stored user_id is what survives them being
    // removed.
    getRequestComments: async ({ requestKind, requestId }) => {
        try {
            return await DBClientWrapper(async client => {
                const result = await client.query(
                    `SELECT
                         c.id,
                         c.event_type,
                         c.stage,
                         c.actor_user_id,
                         COALESCE(au.fullname, au.username, c.actor_user_id) AS actor_name,
                         c.comment,
                         c.created_at
                     FROM mat_request_comment c
                     LEFT JOIN ${MATERIAL_PEOPLE_SQL} au ON au.user_id = c.actor_user_id
                     WHERE c.request_kind = $1
                       AND c.request_id = $2
                     ORDER BY c.created_at ASC, c.id ASC`,
                    [requestKind, requestId]
                );

                return result.rows.map(row => ({
                    id: Number(row.id),
                    eventType: row.event_type,
                    stage: row.stage ?? null,
                    actorUserId: row.actor_user_id ?? null,
                    actorName: row.actor_name ?? null,
                    comment: row.comment ?? null,
                    createdAt: row.created_at,
                }));
            });
        } catch (error) {
            // Same degradation as the mail thread: until the migration lands,
            // an empty thread beats a 500 on the request detail.
            if (isMissingRequestCommentTableError(error)) {
                return [];
            }

            console.error("Error fetching request comments:", error);
            throw error;
        }
    },

    /**
     * Save revised items after items of a mass request were reworked back to
     * the requester. Only the items in Rework take part: their fields are
     * updated, the step each was reworked at reopens (WAITING), and each goes
     * back to Submit at that step. The rest of the batch — done, cancelled, or
     * still with an approver — is left alone.
     */
    saveMassRequestRework: async ({
        massRequestId,
        actorUserId,
        items,
        comment = null,
    }) => {
        try {
            return await DBClientWrapper(async client => {
                await client.query("BEGIN");

                try {
                    await lockMassRequestAnchor(client, massRequestId);
                    const batchItems = await loadMassBatchState(
                        client,
                        massRequestId,
                        { forUpdate: true }
                    );
                    const reworkItems = batchItems.filter(
                        item =>
                            normalizeMassItemStatus(item.status) ===
                            MASS_ITEM_STATUS.REWORK
                    );

                    if (reworkItems.length === 0) {
                        throw Object.assign(
                            new Error("Mass request rework can only be saved while status is Rework"),
                            { statusCode: 409, code: "MASS_REQUEST_REWORK_SAVE_CONFLICT" }
                        );
                    }

                    // The requester answering a rework: required the same as
                    // the single-request surfaces, so the rule does not depend
                    // on request size.
                    const safeComment = assertRequiredActionReason(
                        comment,
                        "resubmit",
                        "comment"
                    );

                    // Step model: each item's reworked stage is its step in
                    // REWORK status (at any level — items can be reworked at
                    // different stages).
                    const reopened = reworkItems.map(item => ({
                        item,
                        reworkStep: item.steps.find(
                            step =>
                                normalizeStepStatus(step.status) === "REWORK"
                        ),
                    }));

                    if (reopened.some(entry => !entry.reworkStep)) {
                        throw Object.assign(
                            new Error("Mass request rework stage is missing"),
                            { statusCode: 409, code: "MASS_REQUEST_REWORK_STAGE_MISSING" }
                        );
                    }

                    const reworkItemIds = reworkItems.map(item => item.id);
                    assertMassItemPayloadWithin(items, batchItems, {
                        editableItemIds: reworkItemIds,
                    });
                    await applyMassItemFieldEdits(
                        client,
                        massRequestId,
                        filterMassItemPayload(items, batchItems, reworkItemIds)
                    );

                    // Reopen each item's reworked step (WAITING), then send each
                    // item back to Submit at that step.
                    await updateMassItemStepRowsById(
                        client,
                        reopened.map(entry => entry.reworkStep.id),
                        { status: "WAITING", acted_at: null, remark: null }
                    );

                    const itemIdsByStage = new Map();
                    for (const { item, reworkStep } of reopened) {
                        const label = stepLabel(reworkStep);
                        if (!itemIdsByStage.has(label)) {
                            itemIdsByStage.set(label, []);
                        }
                        itemIdsByStage.get(label).push(item.id);
                    }
                    for (const [label, itemIds] of itemIdsByStage) {
                        await updateMassItemHeaders(
                            client,
                            massRequestId,
                            itemIds,
                            { status: "Submit", assignedTo: label }
                        );
                    }

                    // The requester answering a rework — the mass rework
                    // dialog now asks for it explicitly (see
                    // assertRequiredActionReason above for the gate).
                    await insertRequestComment(client, {
                        requestKind: REQUEST_COMMENT_KINDS.MASS,
                        requestId: massRequestId,
                        eventType: REQUEST_COMMENT_EVENTS.RESUBMIT,
                        actorUserId,
                        comment: prefixMassItemScope(
                            safeComment,
                            buildMassItemScopeLabel(reworkItems, batchItems)
                        ),
                    });
                    await client.query("COMMIT");

                    const reworkStepLabel = stepLabel(reopened[0].reworkStep);

                    return {
                        mass_request_id: Number(massRequestId),
                        rework_stage: reworkStepLabel,
                        status: "Submit",
                        assigned_to: reworkStepLabel,
                        item_ids: reworkItemIds,
                    };
                } catch (error) {
                    await client.query("ROLLBACK");
                    throw error;
                }
            });
        } catch (error) {
            console.error("Error saving mass request rework:", error);
            throw error;
        }
    },
};

// Test-only export surface (was MaterialModel's Material.__private). The same
// SQL strings + helpers the .cjs tests assert against, now read from the service.
const __private = {
    MATERIAL_ADMIN_USERNAMES_QUERY,
    MATERIAL_APPROVER_ACCESS_QUERY,
    CREATE_SINGLE_REQUEST_INSERT_QUERY,
    GET_SINGLE_REQUEST_LIST_QUERY: buildSingleRequestListQuery("r.created_by = $1"),
    GET_SINGLE_REQUEST_LIST_PRE_REWORK_QUERY,
    GET_ADMINISTRATOR_APPROVER_MASTERS_QUERY,
    GET_SINGLE_REQUEST_APPROVAL_INBOX_QUERY,
    GET_SINGLE_REQUEST_APPROVAL_INBOX_LEGACY_QUERY,
    GET_SINGLE_REQUEST_APPROVAL_INBOX_PRE_REWORK_QUERY,
    updateSingleRequestColumns,
    formatAttachmentDateSegment,
    prepareSingleRequestApprovalEditPatch,
    LOCKED_SINGLE_REQUEST_APPROVAL_SNAPSHOT_QUERY,
    isMissingSingleRequestEditHistoryTableError,
    isMissingSingleRequestReworkColumnsError,
    isMissingReworkEmailTableError,
    GET_MASS_REQUESTS_BY_USER_QUERY,
    GET_MASS_REQUEST_APPROVAL_INBOX_QUERY,
    buildMassRequestsByUserQuery,
    buildMassRequestApprovalInboxQuery,
    EMAIL_REPLY_COUNT_ABSENT_SQL,
    EMAIL_SENT_COUNT_ABSENT_SQL,
    EMAIL_UNANSWERED_COUNT_ABSENT_SQL,
    MASS_REQUEST_SAP_PUSH_STATUS_SQL,
    SINGLE_REQUEST_ATTACHMENT_ROOT,
    MASS_REQUEST_ATTACHMENT_ROOT,
};

module.exports = {
    // in-scope request DB methods (M4): callable directly by controllers/tests
    ...MaterialRequests,
    // test-only surface
    __private,
    // constants re-exported for back-compat with the former helper modules
    STEP_KINDS,
    STEP_STATUS,
    STEP_INITIAL_STATUS,
    MDM_MATERIAL_GROUP_NAME,
    SINGLE_REQUEST_TICKET_TYPES,
    // step engine
    normalizeStepStatus,
    buildApprovalStepPlan,
    resolveActiveStep,
    stepLabel,
    stepLabelByKindLevel,
    resolveAssignedToFromSteps,
    isFinalStepActive,
    findStepByLabel,
    canActorActOnStep,
    buildStepsPayload,
    // single approval
    normalizeUsername,
    normalizeSingleRequestTicketType,
    isAdminMaterialApprover,
    assertRequiredActionReason,
    buildSingleRequestFinalCode,
    // mass final codes (one numeric running number per item, entered one by one)
    assertMassRequestRowsAreCreateOnly,
    resolveMassItemFinalCodeSuffixes,
    assertMassFinalCodesAreDistinct,
    buildMassRequestFinalCodePlan,
    loadMassItemGroupCodes,
    assertMassFinalCodePlanIsAvailable,
    applyMassItemFinalCodes,
    canActorReviseSingleRequest,
    buildLoginUserGroupInfo,
    resolveMaterialMenuAccess,
    refreshMaterialAdminUsernames,
    startMaterialAdminRefresh,
    applyMaterialMenuAccess,
    buildStepApprovePatch,
    buildStepReworkPatch,
    normalizeReworkToLevel,
    buildStepRewindPatch,
    // chain replacement (shared single + mass)
    REWORK_NOTIFY_CHANNELS,
    normalizeReworkNotifyVia,
    isChainReplaceRequested,
    buildStepChainReplacePlan,
    buildReworkNotifyResult,
    assertReworkEmailContent,
    normalizeReworkEmailAttachments,
    resolveReworkEmailCcRecipients,
    resolveReworkEmailRequesterRecipients,
    sendReworkChainReplaceEmail,
    assertActiveApproverUsersExist,
    buildStepRejectPatch,
    // request comment history
    REQUEST_COMMENT_KINDS,
    REQUEST_COMMENT_EVENTS,
    buildRequestCommentRow,
    isMissingRequestCommentTableError,
    insertRequestComment,
    // user preference store
    isMissingUserPreferenceTableError,
    getUserPreference,
    setUserPreference,
    // mass approval
    syncMassRequestItemApprovalSnapshot,
    buildMassStepApprovePatch,
    buildMassStepReworkPatch,
    buildMassStepRejectPatch,
    // template
    buildMaterialDescriptionAndLongText,
    hasValue,
    mapTemplateConfigRows,
    normalizeTemplateValue,
    validateTemplateValues,
    // form schema
    buildMaterialFormSchema,
    // ---- in-scope foundation (M4): SQL builders, step/attachment helpers, queries ----
    resolveSingleRequestMaterialCode,
    SINGLE_REQUEST_MAX_ATTACHMENTS,
    SINGLE_REQUEST_PUBLIC_DIRECTORY,
    SINGLE_REQUEST_ATTACHMENT_ROOT,
    MASS_REQUEST_PUBLIC_DIRECTORY,
    MASS_REQUEST_ATTACHMENT_ROOT,
    formatAttachmentDateSegment,
    isRawSqlExpression,
    LOCKED_SINGLE_REQUEST_APPROVAL_SNAPSHOT_QUERY,
    getLockedSingleRequestApprovalSnapshot,
    loadSingleRequestGroupCodes,
    updateSingleRequestColumns,
    loadRequesterChain,
    insertSingleRequestApprovalSteps,
    loadSingleRequestSteps,
    updateSingleRequestStepRow,
    claimMdmSingleRequestStep,
    insertMassItemApprovalSteps,
    insertMassItemApprovalStepsBatch,
    allocateMassItemIds,
    insertMassRequestItems,
    lockMassRequestAnchor,
    loadMassBatchState,
    buildMassBatchState,
    resolveMassActionCohort,
    updateMassItemStepRowsById,
    planMassApprovalDestinations,
    normalizeMassDecisions,
    claimMdmMassItemStep,
    getSingleRequestAttachments,
    insertSingleRequestAttachment,
    persistSingleRequestAttachmentFiles,
    deleteSingleRequestStoredFiles,
    resolveAttachmentChangeSet,
    assertUploadsCameFromThisRequest,
    buildAttachmentRemovalNote,
    appendCommentNote,
    normalizeAttachmentInstructions,
    applySingleRequestAttachmentChange,
    MASS_REQUEST_MAX_ATTACHMENTS_PER_ITEM,
    getMassRequestItemAttachments,
    insertMassRequestAttachment,
    insertMassRequestAttachmentsBatch,
    persistMassRequestAttachmentFiles,
    applyMassRequestAttachmentChange,
    applyMassRequestItemAttachmentChanges,
    applyMassItemFieldEdits,
    validateMassItemFieldEdits,
    prepareSingleRequestApprovalEditPatch,
    queryUsersWithPageAccessByIds,
    queryActiveMdmMaterialUsers,
    isActorMdmMaterialUser,
    buildSingleRequestStepLateral,
    buildSingleRequestSelectFields,
    buildSingleRequestListQuery,
    buildSingleRequestApprovalInboxQuery,
    GET_SINGLE_REQUEST_APPROVAL_INBOX_QUERY,
    GET_SINGLE_REQUEST_APPROVAL_INBOX_LEGACY_QUERY,
    GET_SINGLE_REQUEST_LIST_PRE_REWORK_QUERY,
    GET_SINGLE_REQUEST_APPROVAL_INBOX_PRE_REWORK_QUERY,
    GET_MASS_REQUESTS_BY_USER_QUERY,
    GET_MASS_REQUEST_APPROVAL_INBOX_QUERY,
    buildMassRequestsByUserQuery,
    buildMassRequestApprovalInboxQuery,
    buildEmailReplyCountSql,
    EMAIL_REPLY_COUNT_ABSENT_SQL,
    buildEmailSentCountSql,
    EMAIL_SENT_COUNT_ABSENT_SQL,
    buildEmailUnansweredCountSql,
    EMAIL_UNANSWERED_COUNT_ABSENT_SQL,
    isMissingSingleRequestEditHistoryTableError,
    isMissingSingleRequestReworkColumnsError,
    isMissingReworkEmailTableError,
    runSingleRequestListQuery,
    runSingleRequestApprovalInboxQuery,
    runMassRequestQuery,
    runMassRequestsByUserQuery,
    runMassRequestApprovalInboxQuery,
    normalizeRowApprovalSteps,
    attachStepPayloadToRow,
    actorMatchesStep,
    isStepRowVisibleForActor,
    INBOX_SCOPES,
    INBOX_SCOPE_MDM_ALL_PARAM,
    normalizeInboxScope,
    hasGrabbedMdmStep,
    applyStepInboxVisibility,
    MASS_BATCH_STATUS_PARTIAL,
    pickMassRepresentativeItem,
    applyMassItemsStateToRow,
    applyMassStepInboxVisibility,
    applyMassRequesterView,
    GET_ADMINISTRATOR_APPROVER_MASTERS_QUERY,
};
