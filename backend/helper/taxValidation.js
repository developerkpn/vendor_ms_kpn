function parseIsPkp(value) {
    return value === true || value === "true" || value === 1 || value === "1";
}

function isTaxFieldEditableAtStep(step, session) {
    if (session?.emp_role_id === "ADMIN") {
        return true;
    }
    if (!step) {
        return false;
    }
    const enabled = Array.isArray(step.enabled_input) ? step.enabled_input : [];
    const disabled = Array.isArray(step.disabled_input)
        ? step.disabled_input
        : [];
    if (enabled.length > 0) {
        return enabled.includes("all") || enabled.includes("npwp");
    }
    if (disabled.length > 0) {
        return !disabled.includes("all") && !disabled.includes("npwp");
    }
    return true;
}

/**
 * Determine whether 16-digit NPWP and 22-digit NITKU validation applies.
 * Scoped to non-CG (UPS/DWS) tickets on steps where tax fields are editable.
 */
function shouldValidateVendorTax({ buId, step, session } = {}) {
    if (String(buId ?? "").toUpperCase() === "CG") {
        return false;
    }
    if (step !== undefined) {
        return isTaxFieldEditableAtStep(step, session);
    }
    return true;
}

/**
 * Validate and normalize vendor tax fields (NPWP 16-digit numeric and NITKU 22-digit numeric)
 * for non-CG (UPS/DWS) tickets.
 * Returns { valid: true } or { valid: false, message: string }.
 */
function validateVendorTaxFields(
    venDetail,
    { isDraft = false, buId = null, step = undefined, session = undefined } = {}
) {
    if (!venDetail || typeof venDetail !== "object") {
        return { valid: true };
    }
    if (!shouldValidateVendorTax({ buId, step, session })) {
        return { valid: true };
    }

    const npwp = String(venDetail.npwp ?? "").trim();
    const nitku = String(venDetail.nitku ?? "").trim();
    const isPkp = parseIsPkp(venDetail.is_pkp);
    const isOverseas =
        venDetail.local_ovs === "OVS" || venDetail.local_ovs === "OVERSEAS";

    if (isDraft) {
        if (npwp.length > 28) {
            return {
                valid: false,
                message: "Nomor NPWP harus tepat 16 digit angka",
            };
        }
        if (nitku.length > 255) {
            return {
                valid: false,
                message: "NITKU harus tepat 22 digit angka",
            };
        }
        venDetail.npwp = npwp;
        venDetail.nitku = nitku;
        venDetail.is_new_npwp = true;
        return { valid: true };
    }

    if (isOverseas) {
        venDetail.npwp = "";
        venDetail.nitku = "";
        venDetail.is_pkp = false;
        venDetail.is_new_npwp = true;
        return { valid: true };
    }

    // Normalize values on payload
    venDetail.npwp = npwp;
    venDetail.nitku = nitku;
    venDetail.is_new_npwp = true;

    if (!npwp) {
        return {
            valid: false,
            message: "Nomor NPWP wajib diisi (16 digit angka tanpa tanda baca)",
        };
    }

    if (/[^0-9]/.test(npwp)) {
        return {
            valid: false,
            message:
                "Nomor NPWP hanya boleh berisi angka (0-9) tanpa tanda baca",
        };
    }

    if (npwp.length !== 16) {
        return {
            valid: false,
            message: "Nomor NPWP harus tepat 16 digit angka",
        };
    }

    if (isPkp && !nitku) {
        return {
            valid: false,
            message: "NITKU wajib diisi untuk vendor PKP (22 digit angka)",
        };
    }

    if (nitku) {
        if (/[^0-9]/.test(nitku)) {
            return {
                valid: false,
                message:
                    "NITKU hanya boleh berisi angka (0-9) tanpa tanda baca",
            };
        }
        if (nitku.length !== 22) {
            return {
                valid: false,
                message: "NITKU harus tepat 22 digit angka",
            };
        }
    }

    return { valid: true };
}

module.exports = {
    isTaxFieldEditableAtStep,
    shouldValidateVendorTax,
    validateVendorTaxFields,
};
