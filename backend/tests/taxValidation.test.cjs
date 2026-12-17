const assert = require("node:assert/strict");
const test = require("node:test");
const { validateVendorTaxFields } = require("../helper/taxValidation");

test("validateVendorTaxFields accepts valid PKP vendor with 16-digit NPWP and 22-digit NITKU", () => {
    const payload = {
        local_ovs: "LOCAL",
        is_pkp: true,
        npwp: " 0123456789010000 ",
        nitku: " 0123456789010000000001 ",
    };
    const res = validateVendorTaxFields(payload, { isDraft: false });
    assert.equal(res.valid, true);
    assert.equal(payload.npwp, "0123456789010000");
    assert.equal(payload.nitku, "0123456789010000000001");
    assert.equal(payload.is_new_npwp, true);
});

test("validateVendorTaxFields rejects 15-digit NPWP with punctuation", () => {
    const res = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: true,
            npwp: "01.234.567.8-901.000",
            nitku: "0123456789010000000001",
        },
        { isDraft: false }
    );
    assert.equal(res.valid, false);
    assert.match(res.message, /angka/i);
});

test("validateVendorTaxFields rejects missing or invalid NITKU for PKP vendor", () => {
    const missing = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: true,
            npwp: "0123456789010000",
            nitku: "",
        },
        { isDraft: false }
    );
    assert.equal(missing.valid, false);
    assert.match(missing.message, /NITKU wajib/i);

    const short = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: true,
            npwp: "0123456789010000",
            nitku: "0123456789010000",
        },
        { isDraft: false }
    );
    assert.equal(short.valid, false);
    assert.match(short.message, /22 digit/i);
});

test("validateVendorTaxFields allows optional NITKU for Non-PKP and skips strict check on draft", () => {
    const nonPkp = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: false,
            npwp: "0123456789010000",
            nitku: "",
        },
        { isDraft: false }
    );
    assert.equal(nonPkp.valid, true);

    const overseasByLocalOvs = validateVendorTaxFields(
        {
            local_ovs: "OVS",
            is_pkp: false,
            npwp: "",
            nitku: "",
        },
        { isDraft: false }
    );
    assert.equal(overseasByLocalOvs.valid, true);

    const overseas = validateVendorTaxFields(
        {
            ven_type: "OVERSEAS",
            is_pkp: false,
            npwp: "",
            nitku: "",
        },
        { isDraft: false }
    );
    assert.equal(overseas.valid, true);

    const draft = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: true,
            npwp: "",
            nitku: "",
        },
        { isDraft: true }
    );
    assert.equal(draft.valid, true);
});
