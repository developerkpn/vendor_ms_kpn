const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const db = require("../config/connection");
const Master = require("../models/MasterModel");
const { mapFileCodeToAiType } = require("../constants/aiValidation");

test("DWS field verification migration defines idempotent VENDOR+STAFF (INIT/VENDOR) A014–A016 rows", () => {
    const sqlPath = path.join(
        __dirname,
        "../migration/20261203_add_dws_field_verification_filetype.sql"
    );
    const sql = fs.readFileSync(sqlPath, "utf8");

    assert.match(sql, /INSERT INTO public\.mst_file_type/i);
    assert.match(sql, /\(1,\s*'A014',\s*'Bukti Verifikasi Lapangan – 1',\s*true\)/);
    assert.match(sql, /\(2,\s*'A015',\s*'Bukti Verifikasi Lapangan – 2',\s*false\)/);
    assert.match(sql, /\(3,\s*'A016',\s*'Bukti Verifikasi Lapangan – 3',\s*false\)/);
    assert.match(sql, /'INIT'/);
    assert.match(sql, /'DWS'/);
    assert.match(sql, /'VENDOR'/);
    assert.match(sql, /WHERE NOT EXISTS/i);
});

test("mapFileCodeToAiType excludes DWS field verification codes A014–A016 from external AI validator", () => {
    assert.equal(mapFileCodeToAiType("DWS", "A014"), null);
    assert.equal(mapFileCodeToAiType("DWS", "A015"), null);
    assert.equal(mapFileCodeToAiType("DWS", "A016"), null);
});

test("Master.GetFileType exposes DWS field verification types to both VENDOR and STAFF", async () => {
    const originalConnect = db.connect;
    const captured = [];
    const dwsRows = [
        {
            file_code: "A005",
            file_type: "NPWP (Tax ID Number)",
            is_mandatory: true,
            approval_role: "VENDOR",
            help: null,
            helpen: null,
            need_exp_date: false,
        },
        {
            file_code: "A011",
            file_type: "Justification Form",
            is_mandatory: true,
            approval_role: "STAFF",
            help: null,
            helpen: null,
            need_exp_date: false,
        },
        {
            file_code: "A014",
            file_type: "Bukti Verifikasi Lapangan – 1",
            is_mandatory: true,
            approval_role: "VENDOR",
            help: "Bukti lapangan atau dokumen pendukung lain untuk membuktikan eksistensi perusahaan",
            helpen: "Field proof or other supporting document to prove company existence",
            need_exp_date: false,
        },
        {
            file_code: "A015",
            file_type: "Bukti Verifikasi Lapangan – 2",
            is_mandatory: false,
            approval_role: "VENDOR",
            help: "Bukti lapangan atau dokumen pendukung lain untuk membuktikan eksistensi perusahaan",
            helpen: "Field proof or other supporting document to prove company existence",
            need_exp_date: false,
        },
        {
            file_code: "A016",
            file_type: "Bukti Verifikasi Lapangan – 3",
            is_mandatory: false,
            approval_role: "VENDOR",
            help: "Bukti lapangan atau dokumen pendukung lain untuk membuktikan eksistensi perusahaan",
            helpen: "Field proof or other supporting document to prove company existence",
            need_exp_date: false,
        },
    ];

    db.connect = async () => ({
        async query(sql, params) {
            captured.push({ sql, params });
            const allowedRoles = params.slice(3);
            return {
                rows: dwsRows
                    .filter(r => allowedRoles.includes(r.approval_role))
                    .map(({ approval_role, ...rest }) => rest),
            };
        },
        release() {},
    });

    try {
        const vendorRows = await Master.GetFileType({
            title: "COMPANY",
            ventype: "LOCAL",
            bu_id: "DWS",
            curpos: "VENDOR",
            trade: "false",
        });
        assert.deepEqual(captured[0].params, [true, true, "DWS", "VENDOR"]);
        assert.deepEqual(
            vendorRows.map(r => r.file_code),
            ["A005", "A014", "A015", "A016"]
        );

        const staffRows = await Master.GetFileType({
            title: "COMPANY",
            ventype: "LOCAL",
            bu_id: "DWS",
            curpos: "STAFF",
            trade: "false",
        });
        assert.deepEqual(
            captured[1].params,
            [true, true, "DWS", "VENDOR", "STAFF"]
        );
        assert.deepEqual(
            staffRows.map(r => r.file_code),
            ["A005", "A011", "A014", "A015", "A016"]
        );
    } finally {
        db.connect = originalConnect;
    }
});
