import * as XLSX from 'xlsx';
import { FACILITIES, FacilityConfig, getFacilityPool } from './facilities.js';
import { SHV_INDICATORS } from './shvIndicators.js';

export interface CallListRecord {
  hospcode: string;
  facilityName: string;
  hn: string;
  cid: string;
  maskedCid: string;
  fullname: string;
  age: number;
  gender: string;
  addrpart: string;
  moo: string;
  tel: string;
  passed: boolean;
  statusLabel: string;
  detail: string;
  serviceDate: string;
}

export interface CallListResponse {
  indicatorId: string;
  indicatorNo: number;
  indicatorName: string;
  targetLabel: string;
  fiscalYear: number;
  hospcode: string;
  status: 'unserved' | 'served' | 'all';
  total: number;
  passedTotal: number;
  pendingTotal: number;
  page: number;
  limit: number;
  list: CallListRecord[];
}

// Reusable SQL fragments matching shvEngine.ts exactly
const ACTIVE_PERSON_FILTER = `COALESCE(p.death, 'N') != 'Y' AND (p.person_discharge_id IS NULL OR p.person_discharge_id = 9) AND p.house_regist_type_id IN ('1','3')`;

const ELDERLY_PP_SPECIAL_FILTER = `(pst.pp_special_code LIKE '1B12%' OR pst.pp_special_code LIKE '1B028%' OR pst.pp_special_code LIKE '1B70%' OR pst.pp_special_code LIKE '1B71%' OR pst.pp_special_code LIKE '1B72%' OR pst.pp_special_code LIKE '1B73%' OR pst.pp_special_code LIKE '1K1%' OR pst.pp_special_code LIKE '1B114%' OR pst.pp_special_code LIKE '1B115%')`;

const HBA1C_MATCH_SQL = `(li.lab_items_code IN (193,198) OR REPLACE(UPPER(li.lab_items_name),'.','') LIKE '%HBA1C%' OR REPLACE(UPPER(li.lab_items_name),'.','') LIKE '%A1C%')`;

const FBS_MATCH_SQL = `(li.lab_items_code IN (206,295,498,76,46) OR ((REPLACE(UPPER(li.lab_items_name),'.','') LIKE '%FBS%' OR REPLACE(UPPER(li.lab_items_name),'.','') LIKE '%FPG%' OR REPLACE(UPPER(li.lab_items_name),'.','') LIKE '%GLUCOSE%') AND UPPER(li.lab_items_name) NOT LIKE '%URINE%' AND UPPER(li.lab_items_name) NOT LIKE '%CSF%'))`;

const PCU_HOSPCODES_SQL = `'05569','05570','05571','05572','05573'`;

function getFiscalYearDateRange(fyThai: number): { startDate: string; endDate: string } {
  const startAD = fyThai - 544;
  const endAD = fyThai - 543;
  return {
    startDate: `${startAD}-10-01`,
    endDate: `${endAD}-09-30`,
  };
}

function maskCid(cid: string): string {
  const clean = (cid || '').replace(/[^0-9]/g, '');
  if (clean.length === 13) {
    return `${clean.slice(0, 1)}-${clean.slice(1, 5)}-xxxxx-${clean.slice(11, 13)}`;
  }
  return clean || '-';
}

function formatGender(sex: any): string {
  const s = String(sex || '').trim();
  if (s === '1') return 'ชาย';
  if (s === '2') return 'หญิง';
  return '-';
}

// Short-lived cache (3 mins) per (fy + indicatorId + hospcode) so pagination & search are instant
interface CachedList {
  cachedAt: number;
  rows: CallListRecord[];
}
const listCache = new Map<string, CachedList>();
const LIST_CACHE_TTL_MS = 3 * 60 * 1000;

interface DmLatest {
  a1cTs: string;
  a1c: number | null;
  fbsTs: string;
  fbs: number | null;
}

interface HtLatest {
  bpTs: string;
  bps: number;
  bpd: number;
}

interface DentalLatest {
  date: string;
  dcaries: number;
  pcaries: number;
}

function parseTimestampedNumber(packed: any): { ts: string; val: number } | null {
  if (!packed) return null;
  const s = String(packed).trim();
  const idx = s.indexOf('|');
  if (idx < 0) return null;
  const ts = s.slice(0, idx);
  const val = Number(s.slice(idx + 1));
  if (!Number.isFinite(val) || val <= 0) return null;
  return { ts, val };
}

function parseTimestampedBp(packed: any): HtLatest | null {
  if (!packed) return null;
  const s = String(packed).trim();
  const idx = s.indexOf('|');
  if (idx < 0) return null;
  const bpTs = s.slice(0, idx);
  const parts = s.slice(idx + 1).split('/');
  if (parts.length !== 2) return null;
  const bps = Number(parts[0]);
  const bpd = Number(parts[1]);
  if (!Number.isFinite(bps) || !Number.isFinite(bpd) || bps <= 0 || bpd <= 0) return null;
  return { bpTs, bps, bpd };
}

function parseDentalTriple(packed: any): DentalLatest | null {
  if (!packed) return null;
  const parts = String(packed).trim().split('|');
  if (parts.length !== 3) return null;
  return {
    date: parts[0],
    dcaries: Number(parts[1] || 0),
    pcaries: Number(parts[2] || 0),
  };
}

async function fetchCrossFacilityDmMap(
  startDate: string,
  endDate: string
): Promise<Map<string, DmLatest>> {
  const globalMap = new Map<string, DmLatest>();
  const batches = await Promise.all(
    FACILITIES.map(async (f) => {
      try {
        const pool = getFacilityPool(f.hospcode);
        const [rows]: any = await pool.query(
          `SELECT
            TRIM(pt.cid) AS cid,
            SUBSTRING_INDEX(
              GROUP_CONCAT(
                CASE WHEN ${HBA1C_MATCH_SQL} AND lo.lab_order_result REGEXP '^[0-9]+(\\.[0-9]+)?$'
                  THEN CONCAT(DATE_FORMAT(o.vstdate, '%Y-%m-%d'), ' ', COALESCE(o.vsttime, '00:00:00'), '|', CAST(lo.lab_order_result AS DECIMAL(6,2)))
                END
                ORDER BY o.vstdate DESC, o.vsttime DESC, o.vn DESC
              ), ',', 1
            ) AS a1c_pair,
            SUBSTRING_INDEX(
              GROUP_CONCAT(
                CASE WHEN ${FBS_MATCH_SQL} AND lo.lab_order_result REGEXP '^[0-9]+(\\.[0-9]+)?$'
                  THEN CONCAT(DATE_FORMAT(o.vstdate, '%Y-%m-%d'), ' ', COALESCE(o.vsttime, '00:00:00'), '|', CAST(lo.lab_order_result AS DECIMAL(6,2)))
                END
                ORDER BY o.vstdate DESC, o.vsttime DESC, o.vn DESC
              ), ',', 1
            ) AS fbs_pair
          FROM clinicmember cm
          JOIN patient pt ON pt.hn = cm.hn
          JOIN ovst o ON o.hn = cm.hn AND o.vstdate BETWEEN ? AND ?
          JOIN lab_head lh ON lh.vn = o.vn
          JOIN lab_order lo ON lo.lab_order_number = lh.lab_order_number
          JOIN lab_items li ON li.lab_items_code = lo.lab_items_code
          WHERE cm.clinic = '001'
            AND cm.clinic_member_status_id = 3
            AND COALESCE(pt.death, 'N') != 'Y'
            AND pt.cid IS NOT NULL AND TRIM(pt.cid) != ''
            AND (${HBA1C_MATCH_SQL} OR ${FBS_MATCH_SQL})
          GROUP BY TRIM(pt.cid)`,
          [startDate, endDate]
        );
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    })
  );

  for (const rows of batches) {
    for (const r of rows) {
      const cid = String(r.cid || '').trim();
      if (!cid) continue;
      const a1c = parseTimestampedNumber(r.a1c_pair);
      const fbs = parseTimestampedNumber(r.fbs_pair);
      if (!a1c && !fbs) continue;
      const prev = globalMap.get(cid) || { a1cTs: '', a1c: null, fbsTs: '', fbs: null };
      if (a1c && a1c.ts >= prev.a1cTs) {
        prev.a1cTs = a1c.ts;
        prev.a1c = a1c.val;
      }
      if (fbs && fbs.ts >= prev.fbsTs) {
        prev.fbsTs = fbs.ts;
        prev.fbs = fbs.val;
      }
      globalMap.set(cid, prev);
    }
  }
  return globalMap;
}

async function fetchCrossFacilityHtMap(
  startDate: string,
  endDate: string
): Promise<Map<string, HtLatest>> {
  const globalMap = new Map<string, HtLatest>();
  const batches = await Promise.all(
    FACILITIES.map(async (f) => {
      try {
        const pool = getFacilityPool(f.hospcode);
        const [rows]: any = await pool.query(
          `SELECT
            TRIM(pt.cid) AS cid,
            SUBSTRING_INDEX(
              GROUP_CONCAT(
                CONCAT(DATE_FORMAT(o.vstdate, '%Y-%m-%d'), ' ', COALESCE(o.vsttime, '00:00:00'), '|', os.bps, '/', os.bpd)
                ORDER BY o.vstdate DESC, o.vsttime DESC, o.vn DESC
              ), ',', 1
            ) AS bp_pair
          FROM clinicmember cm
          JOIN patient pt ON pt.hn = cm.hn
          JOIN ovst o ON o.hn = cm.hn AND o.vstdate BETWEEN ? AND ?
          JOIN opdscreen os ON os.vn = o.vn AND os.bps > 0 AND os.bpd > 0
          WHERE cm.clinic = '002'
            AND cm.clinic_member_status_id = 3
            AND COALESCE(pt.death, 'N') != 'Y'
            AND pt.cid IS NOT NULL AND TRIM(pt.cid) != ''
          GROUP BY TRIM(pt.cid)`,
          [startDate, endDate]
        );
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    })
  );

  for (const rows of batches) {
    for (const r of rows) {
      const cid = String(r.cid || '').trim();
      if (!cid) continue;
      const bp = parseTimestampedBp(r.bp_pair);
      if (!bp) continue;
      const prev = globalMap.get(cid);
      if (!prev || bp.bpTs >= prev.bpTs) {
        globalMap.set(cid, bp);
      }
    }
  }
  return globalMap;
}

async function fetchCrossFacilityDentalMap(
  startDate: string,
  endDate: string
): Promise<Map<string, DentalLatest>> {
  const globalMap = new Map<string, DentalLatest>();
  const batches = await Promise.all(
    FACILITIES.map(async (f) => {
      try {
        const pool = getFacilityPool(f.hospcode);
        const [rows]: any = await pool.query(
          `SELECT
            TRIM(pt.cid) AS cid,
            SUBSTRING_INDEX(
              GROUP_CONCAT(
                CONCAT(DATE_FORMAT(o.vstdate, '%Y-%m-%d'), '|', COALESCE(dc.dcaries, 0), '|', COALESCE(dc.pcaries, 0))
                ORDER BY o.vstdate DESC, o.vn DESC
              ), ',', 1
            ) AS dental_triple
          FROM dental_care dc
          JOIN ovst o ON o.vn = dc.vn AND o.vstdate BETWEEN ? AND ?
          JOIN patient pt ON pt.hn = o.hn
          WHERE pt.cid IS NOT NULL AND TRIM(pt.cid) != ''
          GROUP BY TRIM(pt.cid)`,
          [startDate, endDate]
        );
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    })
  );

  for (const rows of batches) {
    for (const r of rows) {
      const cid = String(r.cid || '').trim();
      if (!cid) continue;
      const d = parseDentalTriple(r.dental_triple);
      if (!d) continue;
      const prev = globalMap.get(cid);
      if (!prev || d.date >= prev.date) {
        globalMap.set(cid, d);
      }
    }
  }
  return globalMap;
}

async function queryFacilityCatchmentPersons(
  fac: FacilityConfig,
  endDate: string,
  ageRange?: [number, number]
): Promise<any[]> {
  try {
    const pool = getFacilityPool(fac.hospcode);
    const ageClause = ageRange
      ? `AND p.birthdate IS NOT NULL AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) BETWEEN ${ageRange[0]} AND ${ageRange[1]}`
      : '';
    const params = ageRange ? [endDate, endDate] : [endDate];
    const [rows]: any = await pool.query(
      `SELECT
        COALESCE(p.patient_hn, '-') AS hn,
        TRIM(p.cid) AS cid,
        CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
        CASE WHEN p.birthdate IS NOT NULL THEN TIMESTAMPDIFF(YEAR, p.birthdate, ?) ELSE 0 END AS age,
        p.sex,
        COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
        COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
        COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel
      FROM person p
      LEFT JOIN house h ON h.house_id = p.house_id
      LEFT JOIN village v ON v.village_id = p.village_id
      LEFT JOIN patient pt ON pt.hn = p.patient_hn
      WHERE ${ACTIVE_PERSON_FILTER}
        AND p.cid IS NOT NULL AND TRIM(p.cid) != ''
        ${ageClause}
      ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address`,
      params
    );
    return Array.isArray(rows) ? rows : [];
  } catch (err: any) {
    console.error(`[CallList Catchment Error ${fac.hospcode}]:`, err?.message);
    return [];
  }
}

function buildRecord(
  fac: FacilityConfig,
  r: any,
  passed: boolean,
  detail: string,
  serviceDate: string
): CallListRecord {
  const cid = String(r.cid || '').trim();
  const mooRaw = String(r.moo || '-').trim();
  return {
    hospcode: fac.hospcode,
    facilityName: fac.shortName,
    hn: String(r.hn || '-'),
    cid,
    maskedCid: maskCid(cid),
    fullname: String(r.fullname || '-').trim(),
    age: Number(r.age || 0),
    gender: formatGender(r.sex),
    addrpart: String(r.addrpart || '-').trim() || '-',
    moo: mooRaw && mooRaw !== '-' ? `หมู่ ${mooRaw}` : '-',
    tel: String(r.tel || '-').trim() || '-',
    passed,
    statusLabel: passed ? 'ผ่านเกณฑ์ / รับบริการแล้ว' : 'ยังไม่ผ่านเกณฑ์ (ติดตาม)',
    detail,
    serviceDate: serviceDate || '-',
  };
}

async function queryFacilityCallList(
  fac: FacilityConfig,
  indicatorId: string,
  startDate: string,
  endDate: string,
  fyThai: number,
  sharedMaps?: {
    dmMap?: Map<string, DmLatest>;
    htMap?: Map<string, HtLatest>;
    dentalMap?: Map<string, DentalLatest>;
  }
): Promise<CallListRecord[]> {
  const pool = getFacilityPool(fac.hospcode);

  // Cross-mapped KPI 8: dm_controlled
  if (indicatorId === 'dm_controlled' && sharedMaps?.dmMap) {
    const persons = await queryFacilityCatchmentPersons(fac, endDate);
    const seenCids = new Set<string>();
    const out: CallListRecord[] = [];
    for (const p of persons) {
      const cid = String(p.cid || '').trim();
      if (!cid || seenCids.has(cid)) continue;
      const dm = sharedMaps.dmMap.get(cid);
      if (!dm) continue;
      seenCids.add(cid);
      const passed =
        (dm.a1c !== null && dm.a1c > 0 && dm.a1c < 7) ||
        (dm.a1c === null && dm.fbs !== null && dm.fbs >= 70 && dm.fbs <= 130);
      const useA1c = dm.a1c !== null && dm.a1c > 0 && dm.a1c <= 30;
      const detail = useA1c
        ? `HbA1c ล่าสุด: ${dm.a1c}%`
        : `FBS ล่าสุด: ${dm.fbs ?? dm.a1c ?? 0} mg/dL`;
      const svcDate = (useA1c ? dm.a1cTs : dm.fbsTs || dm.a1cTs).slice(0, 10);
      out.push(buildRecord(fac, p, passed, detail, svcDate));
    }
    out.sort((a, b) => b.serviceDate.localeCompare(a.serviceDate));
    return out;
  }

  // Cross-mapped KPI 9: ht_controlled
  if (indicatorId === 'ht_controlled' && sharedMaps?.htMap) {
    const persons = await queryFacilityCatchmentPersons(fac, endDate);
    const seenCids = new Set<string>();
    const out: CallListRecord[] = [];
    for (const p of persons) {
      const cid = String(p.cid || '').trim();
      if (!cid || seenCids.has(cid)) continue;
      const ht = sharedMaps.htMap.get(cid);
      if (!ht) continue;
      seenCids.add(cid);
      const passed = ht.bps > 0 && ht.bps < 140 && ht.bpd > 0 && ht.bpd < 90;
      const detail = `BP ล่าสุด: ${ht.bps}/${ht.bpd} mmHg`;
      const svcDate = ht.bpTs.slice(0, 10);
      out.push(buildRecord(fac, p, passed, detail, svcDate));
    }
    out.sort((a, b) => b.serviceDate.localeCompare(a.serviceDate));
    return out;
  }

  // Cross-mapped KPI 10 & 11: dental_caries_free_0_5 / dental_caries_free_6_12
  if (
    (indicatorId === 'dental_caries_free_0_5' || indicatorId === 'dental_caries_free_6_12') &&
    sharedMaps?.dentalMap
  ) {
    const is05 = indicatorId === 'dental_caries_free_0_5';
    const persons = await queryFacilityCatchmentPersons(fac, endDate, is05 ? [0, 5] : [6, 12]);
    const seenCids = new Set<string>();
    const out: CallListRecord[] = [];
    for (const p of persons) {
      const cid = String(p.cid || '').trim();
      if (!cid || seenCids.has(cid)) continue;
      const d = sharedMaps.dentalMap.get(cid);
      if (!d) continue;
      seenCids.add(cid);
      const passed = is05 ? d.dcaries === 0 && d.pcaries === 0 : d.pcaries === 0;
      const detail = is05
        ? passed
          ? 'ฟันดีไม่มีผุ (0 ซี่)'
          : `พบฟันน้ำนมผุ ${d.dcaries} ซี่${d.pcaries > 0 ? ` / ฟันแท้ผุ ${d.pcaries} ซี่` : ''}`
        : passed
        ? 'ฟันดีไม่มีผุ (0 ซี่)'
        : `พบฟันแท้ผุ ${d.pcaries} ซี่`;
      out.push(buildRecord(fac, p, passed, detail, d.date));
    }
    out.sort((a, b) => b.serviceDate.localeCompare(a.serviceDate));
    return out;
  }

  // Special handling for Indicator #13 (pcu_telemedicine):
  // Real Telemedicine is recorded in 11101 (hos) tagged by o.hospsub
  if (indicatorId === 'pcu_telemedicine') {
    try {
      const hospPool = getFacilityPool('11101');
      const [teleRows]: any = await hospPool.query(
        `SELECT
          o.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, MAX(o.vstdate)) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS svc_date,
          COUNT(DISTINCT o.vn) AS tele_cnt
        FROM ovst o
        JOIN patient pt ON pt.hn = o.hn
        LEFT JOIN opitemrece oi ON oi.vn = o.vn AND oi.icode = '3010908'
        LEFT JOIN telemedicine_list tl ON tl.vn = o.vn
        WHERE o.vstdate BETWEEN ? AND ?
          AND (o.an IS NULL OR o.an = '')
          AND COALESCE(NULLIF(TRIM(o.hospsub), ''), '11101') = ?
          AND (o.ovstist = '17' OR oi.icode IS NOT NULL OR tl.vn IS NOT NULL)
        GROUP BY o.hn
        ORDER BY MAX(o.vstdate) DESC
        LIMIT 3000`,
        [startDate, endDate, fac.hospcode]
      );

      const servedCids = new Set<string>();
      const servedRecords: CallListRecord[] = (teleRows || []).map((r: any) => {
        const cid = String(r.cid || '').trim();
        if (cid) servedCids.add(cid);
        return buildRecord(
          fac,
          r,
          true,
          `ได้รับบริการ Telemedicine ${Number(r.tele_cnt || 1)} ครั้ง`,
          String(r.svc_date || '-')
        );
      });

      const opdWhereExtra =
        fac.hospcode === '11101'
          ? `AND COALESCE(NULLIF(TRIM(o.hospsub), ''), '11101') = '11101'`
          : '';

      const [opdRows]: any = await pool.query(
        `SELECT
          o.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, MAX(o.vstdate)) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS svc_date
        FROM ovst o
        JOIN patient pt ON pt.hn = o.hn
        WHERE o.vstdate BETWEEN ? AND ?
          AND (o.an IS NULL OR o.an = '')
          ${opdWhereExtra}
        GROUP BY o.hn
        ORDER BY MAX(o.vstdate) DESC
        LIMIT 3000`,
        [startDate, endDate]
      );

      const unservedRecords: CallListRecord[] = (opdRows || [])
        .filter((r: any) => {
          const cid = String(r.cid || '').trim();
          return !cid || !servedCids.has(cid);
        })
        .map((r: any) =>
          buildRecord(
            fac,
            r,
            false,
            'รับบริการ OPD ปกติ (ยังไม่เคย Telemed)',
            String(r.svc_date || '-')
          )
        );

      return [...servedRecords, ...unservedRecords];
    } catch (err: any) {
      console.error(`[CallList Error ${fac.hospcode} pcu_telemedicine]:`, err?.message);
      return [];
    }
  }

  let sql = '';
  let params: any[] = [];

  switch (indicatorId) {
    case 'child_dev_0_5':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN (
            EXISTS (SELECT 1 FROM person_wbc w JOIN person_wbc_nutrition wn ON wn.person_wbc_id=w.person_wbc_id WHERE w.person_id=p.person_id AND wn.nutrition_date BETWEEN ? AND ?)
            OR EXISTS (SELECT 1 FROM person_epi e JOIN person_epi_nutrition en ON en.person_epi_id=e.person_epi_id WHERE e.person_id=p.person_id AND en.nutrition_date BETWEEN ? AND ?)
            OR EXISTS (SELECT 1 FROM ovst o JOIN pp_special ps ON ps.vn=o.vn JOIN pp_special_type pst ON pst.pp_special_type_id=ps.pp_special_type_id WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND pst.pp_special_code LIKE '1B2%')
            OR EXISTS (SELECT 1 FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10 IN ('Z001','Z134'))
          ) THEN 1 ELSE 0 END AS is_passed,
          COALESCE(
            (SELECT DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') FROM ovst o JOIN pp_special ps ON ps.vn=o.vn JOIN pp_special_type pst ON pst.pp_special_type_id=ps.pp_special_type_id WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND pst.pp_special_code LIKE '1B2%'),
            (SELECT DATE_FORMAT(MAX(wn.nutrition_date), '%Y-%m-%d') FROM person_wbc w JOIN person_wbc_nutrition wn ON wn.person_wbc_id=w.person_wbc_id WHERE w.person_id=p.person_id AND wn.nutrition_date BETWEEN ? AND ?),
            (SELECT DATE_FORMAT(MAX(en.nutrition_date), '%Y-%m-%d') FROM person_epi e JOIN person_epi_nutrition en ON en.person_epi_id=e.person_epi_id WHERE e.person_id=p.person_id AND en.nutrition_date BETWEEN ? AND ?),
            (SELECT DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10 IN ('Z001','Z134')),
            ''
          ) AS svc_date,
          'child_dev' AS detail_kind,
          '' AS detail_val
        FROM person p
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) BETWEEN 0 AND 5
        ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address
        LIMIT 3000
      `;
      params = [
        endDate,
        startDate, endDate,
        startDate, endDate,
        startDate, endDate,
        startDate, endDate,
        startDate, endDate,
        startDate, endDate,
        startDate, endDate,
        startDate, endDate,
        endDate,
      ];
      break;

    case 'elderly_9_domains':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN (
            EXISTS (SELECT 1 FROM ovst o JOIN pp_special ps ON ps.vn=o.vn JOIN pp_special_type pst ON pst.pp_special_type_id=ps.pp_special_type_id WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND ${ELDERLY_PP_SPECIAL_FILTER})
            OR EXISTS (SELECT 1 FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10 = 'Z138')
          ) THEN 1 ELSE 0 END AS is_passed,
          COALESCE(
            (SELECT DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') FROM ovst o JOIN pp_special ps ON ps.vn=o.vn JOIN pp_special_type pst ON pst.pp_special_type_id=ps.pp_special_type_id WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND ${ELDERLY_PP_SPECIAL_FILTER}),
            (SELECT DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10 = 'Z138'),
            ''
          ) AS svc_date,
          'elderly' AS detail_kind,
          '' AS detail_val
        FROM person p
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) >= 60
        ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address
        LIMIT 5000
      `;
      params = [
        endDate,
        startDate, endDate,
        startDate, endDate,
        startDate, endDate,
        startDate, endDate,
        endDate,
      ];
      break;

    case 'anc_before_12w':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN COALESCE(
            MIN(CASE WHEN CAST(pas.pa_week AS UNSIGNED) > 0 THEN CAST(pas.pa_week AS UNSIGNED) END),
            CASE WHEN CAST(pa.ga AS UNSIGNED) > 0 THEN CAST(pa.ga AS UNSIGNED) END,
            0
          ) > 0 AND COALESCE(
            MIN(CASE WHEN CAST(pas.pa_week AS UNSIGNED) > 0 THEN CAST(pas.pa_week AS UNSIGNED) END),
            CASE WHEN CAST(pa.ga AS UNSIGNED) > 0 THEN CAST(pa.ga AS UNSIGNED) END,
            0
          ) <= 12 THEN 1 ELSE 0 END AS is_passed,
          DATE_FORMAT(pa.anc_register_date, '%Y-%m-%d') AS svc_date,
          'anc_ga' AS detail_kind,
          COALESCE(
            MIN(CASE WHEN CAST(pas.pa_week AS UNSIGNED) > 0 THEN CAST(pas.pa_week AS UNSIGNED) END),
            CASE WHEN CAST(pa.ga AS UNSIGNED) > 0 THEN CAST(pa.ga AS UNSIGNED) END,
            0
          ) AS detail_val
        FROM person_anc pa
        JOIN person p ON p.person_id = pa.person_id
        LEFT JOIN person_anc_service pas ON pas.person_anc_id = pa.person_anc_id
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE ${ACTIVE_PERSON_FILTER}
          AND pa.anc_register_date BETWEEN ? AND ?
        GROUP BY pa.person_anc_id
        ORDER BY pa.anc_register_date DESC
        LIMIT 1000
      `;
      params = [endDate, startDate, endDate];
      break;

    case 'postnatal_3_times':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN GREATEST(
            COUNT(DISTINCT pc.person_anc_preg_care_id),
            (CASE WHEN pa.post_labor_service1_date IS NOT NULL THEN 1 ELSE 0 END +
             CASE WHEN pa.post_labor_service2_date IS NOT NULL THEN 1 ELSE 0 END +
             CASE WHEN pa.post_labor_service3_date IS NOT NULL THEN 1 ELSE 0 END)
          ) >= 3 THEN 1 ELSE 0 END AS is_passed,
          DATE_FORMAT(pa.labor_date, '%Y-%m-%d') AS svc_date,
          'postnatal' AS detail_kind,
          GREATEST(
            COUNT(DISTINCT pc.person_anc_preg_care_id),
            (CASE WHEN pa.post_labor_service1_date IS NOT NULL THEN 1 ELSE 0 END +
             CASE WHEN pa.post_labor_service2_date IS NOT NULL THEN 1 ELSE 0 END +
             CASE WHEN pa.post_labor_service3_date IS NOT NULL THEN 1 ELSE 0 END)
          ) AS detail_val
        FROM person_anc pa
        JOIN person p ON p.person_id = pa.person_id
        LEFT JOIN person_anc_preg_care pc ON pc.person_anc_id = pa.person_anc_id
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE ${ACTIVE_PERSON_FILTER}
          AND pa.labor_date BETWEEN ? AND ?
        GROUP BY pa.person_anc_id
        ORDER BY pa.labor_date DESC
        LIMIT 1000
      `;
      params = [endDate, startDate, endDate];
      break;

    case 'vaccine_under_1':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN COALESCE(vx.vax_cnt, 0) >= 6 THEN 1 ELSE 0 END AS is_passed,
          DATE_FORMAT(p.birthdate, '%Y-%m-%d') AS svc_date,
          'vaccine_1' AS detail_kind,
          COALESCE(vx.vax_cnt, 0) AS detail_val
        FROM person p
        LEFT JOIN (
          SELECT person_id, COUNT(DISTINCT vcode) AS vax_cnt
          FROM (
            SELECT w.person_id, TRIM(wv.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_wbc w ON w.person_id = p2.person_id
            JOIN person_wbc_service ws ON ws.person_wbc_id = w.person_wbc_id
            JOIN person_wbc_vaccine_detail wvd ON wvd.person_wbc_service_id = ws.person_wbc_service_id
            JOIN wbc_vaccine wv ON wv.wbc_vaccine_id = wvd.wbc_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 1 YEAR) AND DATE_SUB(?, INTERVAL 1 YEAR)
              AND wv.export_vaccine_code IS NOT NULL AND TRIM(wv.export_vaccine_code) != ''
            UNION
            SELECT e.person_id, TRIM(evc.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_epi e ON e.person_id = p2.person_id
            JOIN person_epi_vaccine ev ON ev.person_epi_id = e.person_epi_id
            JOIN person_epi_vaccine_list evl ON evl.person_epi_vaccine_id = ev.person_epi_vaccine_id
            JOIN epi_vaccine evc ON evc.epi_vaccine_id = evl.epi_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 1 YEAR) AND DATE_SUB(?, INTERVAL 1 YEAR)
              AND evc.export_vaccine_code IS NOT NULL AND TRIM(evc.export_vaccine_code) != ''
            UNION
            SELECT pve.person_id, TRIM(pv.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_vaccine_elsewhere pve ON pve.person_id = p2.person_id
            JOIN person_vaccine pv ON pv.person_vaccine_id = pve.person_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 1 YEAR) AND DATE_SUB(?, INTERVAL 1 YEAR)
              AND pv.export_vaccine_code IS NOT NULL AND TRIM(pv.export_vaccine_code) != ''
          ) all_vx
          GROUP BY person_id
        ) vx ON vx.person_id = p.person_id
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.birthdate IS NOT NULL
          AND p.birthdate BETWEEN DATE_SUB(?, INTERVAL 1 YEAR) AND DATE_SUB(?, INTERVAL 1 YEAR)
        ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address
        LIMIT 2000
      `;
      params = [endDate, startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate];
      break;

    case 'vaccine_under_5':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN COALESCE(vx.has_035, 0) = 1 AND COALESCE(vx.has_085, 0) = 1 THEN 1 ELSE 0 END AS is_passed,
          DATE_FORMAT(p.birthdate, '%Y-%m-%d') AS svc_date,
          'vaccine_5' AS detail_kind,
          CONCAT(COALESCE(vx.vax_cnt, 0), '|', COALESCE(vx.has_035, 0), '|', COALESCE(vx.has_085, 0)) AS detail_val
        FROM person p
        LEFT JOIN (
          SELECT
            person_id,
            COUNT(DISTINCT vcode) AS vax_cnt,
            MAX(CASE WHEN vcode = '035' THEN 1 ELSE 0 END) AS has_035,
            MAX(CASE WHEN vcode = '085' THEN 1 ELSE 0 END) AS has_085
          FROM (
            SELECT w.person_id, TRIM(wv.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_wbc w ON w.person_id = p2.person_id
            JOIN person_wbc_service ws ON ws.person_wbc_id = w.person_wbc_id
            JOIN person_wbc_vaccine_detail wvd ON wvd.person_wbc_service_id = ws.person_wbc_service_id
            JOIN wbc_vaccine wv ON wv.wbc_vaccine_id = wvd.wbc_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 5 YEAR) AND DATE_SUB(?, INTERVAL 5 YEAR)
              AND wv.export_vaccine_code IS NOT NULL AND TRIM(wv.export_vaccine_code) != ''
            UNION
            SELECT e.person_id, TRIM(evc.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_epi e ON e.person_id = p2.person_id
            JOIN person_epi_vaccine ev ON ev.person_epi_id = e.person_epi_id
            JOIN person_epi_vaccine_list evl ON evl.person_epi_vaccine_id = ev.person_epi_vaccine_id
            JOIN epi_vaccine evc ON evc.epi_vaccine_id = evl.epi_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 5 YEAR) AND DATE_SUB(?, INTERVAL 5 YEAR)
              AND evc.export_vaccine_code IS NOT NULL AND TRIM(evc.export_vaccine_code) != ''
            UNION
            SELECT pve.person_id, TRIM(pv.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_vaccine_elsewhere pve ON pve.person_id = p2.person_id
            JOIN person_vaccine pv ON pv.person_vaccine_id = pve.person_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 5 YEAR) AND DATE_SUB(?, INTERVAL 5 YEAR)
              AND pv.export_vaccine_code IS NOT NULL AND TRIM(pv.export_vaccine_code) != ''
          ) all_vx
          GROUP BY person_id
        ) vx ON vx.person_id = p.person_id
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.birthdate IS NOT NULL
          AND p.birthdate BETWEEN DATE_SUB(?, INTERVAL 5 YEAR) AND DATE_SUB(?, INTERVAL 5 YEAR)
        ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address
        LIMIT 2000
      `;
      params = [endDate, startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate];
      break;

    case 'dm_screen_35plus':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN (
            EXISTS (SELECT 1 FROM person_dmht_screen_summary dmht WHERE dmht.person_id=p.person_id AND dmht.bdg_year=? AND dmht.person_dm_screen_status_id IN (1,2,3))
            OR EXISTS (SELECT 1 FROM person_ncd pn JOIN person_ncd_screen pns ON pns.person_ncd_id=pn.person_ncd_id WHERE pn.person_id=p.person_id AND pns.person_ncd_screen_date BETWEEN ? AND ?)
            OR EXISTS (SELECT 1 FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10='Z131')
          ) THEN 1 ELSE 0 END AS is_passed,
          COALESCE(
            (SELECT DATE_FORMAT(MAX(dmht.last_screen_datetime), '%Y-%m-%d') FROM person_dmht_screen_summary dmht WHERE dmht.person_id=p.person_id AND dmht.bdg_year=? AND dmht.person_dm_screen_status_id IN (1,2,3)),
            (SELECT DATE_FORMAT(MAX(pns.person_ncd_screen_date), '%Y-%m-%d') FROM person_ncd pn JOIN person_ncd_screen pns ON pns.person_ncd_id=pn.person_ncd_id WHERE pn.person_id=p.person_id AND pns.person_ncd_screen_date BETWEEN ? AND ?),
            (SELECT DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10='Z131'),
            ''
          ) AS svc_date,
          'dm_screen' AS detail_kind,
          '' AS detail_val
        FROM person p
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) >= 35
          AND (p.patient_hn IS NULL OR p.patient_hn NOT IN (SELECT hn FROM clinicmember WHERE clinic = '001' AND clinic_member_status_id = 3))
        ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address
        LIMIT 6000
      `;
      params = [endDate, fyThai, startDate, endDate, startDate, endDate, fyThai, startDate, endDate, startDate, endDate, endDate];
      break;

    case 'pcu_vs_hospital_ratio':
    default: {
      const excludePcuTelemed =
        fac.hospcode === '11101'
          ? `AND NOT (o.ovstist = '17' AND TRIM(COALESCE(o.hospsub, '')) IN (${PCU_HOSPCODES_SQL}))`
          : '';
      sql = `
        SELECT
          o.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, MAX(o.vstdate)) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          ${fac.type === 'PCU' ? '1' : '0'} AS is_passed,
          DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS svc_date,
          'opd_ratio' AS detail_kind,
          COUNT(o.vn) AS detail_val
        FROM ovst o
        JOIN patient pt ON pt.hn = o.hn
        WHERE o.vstdate BETWEEN ? AND ?
          AND (o.an IS NULL OR o.an = '')
          ${excludePcuTelemed}
        GROUP BY o.hn
        ORDER BY COUNT(o.vn) DESC, MAX(o.vstdate) DESC
        LIMIT 2000
      `;
      params = [startDate, endDate];
      break;
    }
  }

  try {
    const [rows]: any = await pool.query(sql, params);
    return (rows || []).map((r: any): CallListRecord => {
      const passed = Number(r.is_passed) === 1;
      const kind = String(r.detail_kind || '');
      const val = r.detail_val;
      let detail = '-';
      switch (kind) {
        case 'child_dev':
          detail = passed ? 'คัดกรองพัฒนาการแล้ว' : 'ยังไม่พบประวัติคัดกรองในปีงบ';
          break;
        case 'elderly':
          detail = passed ? 'คัดกรองสุขภาพผู้สูงอายุแล้ว' : 'ยังไม่พบประวัติคัดกรองในปีงบ';
          break;
        case 'anc_ga':
          detail = `GA แรกพบ: ${val || 0} สัปดาห์`;
          break;
        case 'postnatal':
          detail = `เยี่ยมหลังคลอดแล้ว ${val || 0} / 3 ครั้ง`;
          break;
        case 'vaccine_1':
          detail = `ได้รับวัคซีนรวม ${val || 0} / 6 ชนิด`;
          break;
        case 'vaccine_5': {
          const [cnt, has035, has085] = String(val || '0|0|0').split('|');
          const missing: string[] = [];
          if (has035 !== '1') missing.push('DTP5');
          if (has085 !== '1') missing.push('OPV5');
          detail =
            missing.length === 0
              ? `ได้รับวัคซีน ${cnt} ชนิด (ครบ DTP5+OPV5)`
              : `ได้รับวัคซีน ${cnt} ชนิด (ขาด ${missing.join(', ')})`;
          break;
        }
        case 'dm_screen':
          detail = passed ? 'คัดกรองเบาหวานแล้ว' : 'ยังไม่พบประวัติคัดกรองในปีงบ';
          break;
        case 'opd_ratio':
          detail = `รับบริการ ${val || 0} ครั้ง (${fac.type === 'PCU' ? 'รพ.สต.' : 'รพ.แม่ข่าย'})`;
          break;
        default:
          detail = String(val || '-');
      }

      return buildRecord(fac, r, passed, detail, String(r.svc_date || '-'));
    });
  } catch (err: any) {
    console.error(`[CallList Error ${fac.hospcode} ${indicatorId}]:`, err?.message);
    return [];
  }
}

export class ShvCallListService {
  private static async getAllRecords(
    indicatorId: string,
    fyThai: number,
    hospcode: string
  ): Promise<CallListRecord[]> {
    const cacheKey = `${fyThai}:${indicatorId}:${hospcode}`;
    const cached = listCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < LIST_CACHE_TTL_MS) {
      return cached.rows;
    }

    const { startDate, endDate } = getFiscalYearDateRange(fyThai);
    const targetFacilities =
      hospcode && hospcode !== 'ALL'
        ? FACILITIES.filter((f) => f.hospcode === hospcode)
        : indicatorId === 'pcu_telemedicine'
        ? FACILITIES.filter((f) => f.type === 'PCU')
        : FACILITIES;

    // Pre-fetch cross-facility clinical maps once when needed
    const sharedMaps: {
      dmMap?: Map<string, DmLatest>;
      htMap?: Map<string, HtLatest>;
      dentalMap?: Map<string, DentalLatest>;
    } = {};

    if (indicatorId === 'dm_controlled') {
      sharedMaps.dmMap = await fetchCrossFacilityDmMap(startDate, endDate);
    } else if (indicatorId === 'ht_controlled') {
      sharedMaps.htMap = await fetchCrossFacilityHtMap(startDate, endDate);
    } else if (
      indicatorId === 'dental_caries_free_0_5' ||
      indicatorId === 'dental_caries_free_6_12'
    ) {
      sharedMaps.dentalMap = await fetchCrossFacilityDentalMap(startDate, endDate);
    }

    const batches = await Promise.all(
      targetFacilities.map((fac) =>
        queryFacilityCallList(fac, indicatorId, startDate, endDate, fyThai, sharedMaps)
      )
    );
    const merged = batches.flat();

    listCache.set(cacheKey, {
      cachedAt: Date.now(),
      rows: merged,
    });
    return merged;
  }

  static async getCallList(options: {
    indicatorId: string;
    fyThai: number;
    hospcode?: string;
    status?: 'unserved' | 'served' | 'all';
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<CallListResponse> {
    const ind = SHV_INDICATORS.find((i) => i.id === options.indicatorId);
    if (!ind) throw new Error(`Indicator '${options.indicatorId}' not found`);

    const hospcode = options.hospcode || 'ALL';
    const status = options.status || 'unserved';
    const page = Math.max(1, Number(options.page || 1));
    const limit = Math.min(200, Math.max(10, Number(options.limit || 50)));
    const q = (options.search || '').trim().toLowerCase();

    const allRows = await this.getAllRecords(ind.id, options.fyThai, hospcode);
    const passedTotal = allRows.filter((r) => r.passed).length;
    const pendingTotal = allRows.length - passedTotal;

    let filtered = allRows;
    if (status === 'unserved') {
      filtered = filtered.filter((r) => !r.passed);
    } else if (status === 'served') {
      filtered = filtered.filter((r) => r.passed);
    }

    if (q) {
      filtered = filtered.filter(
        (r) =>
          r.fullname.toLowerCase().includes(q) ||
          r.hn.toLowerCase().includes(q) ||
          r.cid.includes(q) ||
          r.addrpart.toLowerCase().includes(q) ||
          r.moo.toLowerCase().includes(q) ||
          r.facilityName.toLowerCase().includes(q)
      );
    }

    const total = filtered.length;
    const offset = (page - 1) * limit;
    const list = filtered.slice(offset, offset + limit);

    return {
      indicatorId: ind.id,
      indicatorNo: ind.no,
      indicatorName: ind.name,
      targetLabel: ind.targetLabel,
      fiscalYear: options.fyThai,
      hospcode,
      status,
      total,
      passedTotal,
      pendingTotal,
      page,
      limit,
      list,
    };
  }

  static async exportCallListExcel(options: {
    indicatorId: string;
    fyThai: number;
    hospcode?: string;
    status?: 'unserved' | 'served' | 'all';
  }): Promise<{ buffer: Buffer; filename: string }> {
    const ind = SHV_INDICATORS.find((i) => i.id === options.indicatorId);
    if (!ind) throw new Error(`Indicator '${options.indicatorId}' not found`);

    const hospcode = options.hospcode || 'ALL';
    const status = options.status || 'unserved';
    const allRows = await this.getAllRecords(ind.id, options.fyThai, hospcode);

    const filtered =
      status === 'unserved'
        ? allRows.filter((r) => !r.passed)
        : status === 'served'
        ? allRows.filter((r) => r.passed)
        : allRows;

    const excelRows = filtered.slice(0, 10000).map((r, idx) => ({
      'ลำดับ': idx + 1,
      'หน่วยบริการ': r.facilityName,
      'รหัสหน่วยบริการ': r.hospcode,
      'HN': r.hn,
      'เลขบัตรประชาชน': r.cid || '-',
      'ชื่อ - นามสกุล': r.fullname,
      'อายุ (ปี)': r.age,
      'เพศ': r.gender,
      'บ้านเลขที่': r.addrpart,
      'หมู่ที่': r.moo,
      'เบอร์โทรศัพท์': r.tel,
      'สถานะ': r.statusLabel,
      'รายละเอียด / ผลตรวจ': r.detail,
      'วันที่บริการล่าสุด': r.serviceDate || '-',
    }));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(excelRows);
    ws['!cols'] = [
      { wch: 7 },
      { wch: 18 },
      { wch: 14 },
      { wch: 12 },
      { wch: 16 },
      { wch: 24 },
      { wch: 9 },
      { wch: 7 },
      { wch: 12 },
      { wch: 10 },
      { wch: 14 },
      { wch: 24 },
      { wch: 28 },
      { wch: 14 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, `SHV_${ind.no}_CallList`);

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const filename = `SHV${ind.no}_${ind.id}_${hospcode}_${status}_FY${options.fyThai}.xlsx`;
    return { buffer, filename };
  }
}
