import * as XLSX from 'xlsx';
import { FACILITIES, FacilityConfig, getFacilityPool } from './facilities.js';
import { SHV_INDICATORS, ShvIndicatorDef } from './shvIndicators.js';

export interface IndicatorMetric {
  no: number;
  id: string;
  name: string;
  shortName: string;
  targetPercent: number;
  targetLabel: string;
  category: ShvIndicatorDef['category'];
  iconKey: string;
  formulaDesc: string;
  unit: string;
  numerator: number;
  denominator: number;
  percent: number;
  passed: boolean;
  passedFacilitiesCount?: number;
  totalFacilitiesCount?: number;
}

export interface FacilitySummary {
  hospcode: string;
  name: string;
  shortName: string;
  subdistrict: string;
  type: 'HOSPITAL' | 'PCU';
  online: boolean;
  error?: string;
  opdVisits: number;
  passedCount: number;
  totalIndicators: number;
  passRate: number;
  metrics: IndicatorMetric[];
}

export interface ShvDashboardResponse {
  fiscalYear: number;
  startDate: string;
  endDate: string;
  generatedAt: string;
  selectedHospcode: string;
  onlineFacilities: number;
  totalFacilities: number;
  summary: {
    passedCount: number;
    failedCount: number;
    totalIndicators: number;
    passRate: number;
    passedList: IndicatorMetric[];
    failedList: IndicatorMetric[];
  };
  indicators: IndicatorMetric[];
  facilities: FacilitySummary[];
}

// Cache by fiscalYear (TTL 10 mins)
interface CachedFyResult {
  cachedAt: number;
  startDate: string;
  endDate: string;
  facilities: FacilitySummary[];
}
const fyCache = new Map<number, CachedFyResult>();
const CACHE_TTL_MS = 10 * 60 * 1000;

function getFiscalYearDateRange(fyThai: number): { startDate: string; endDate: string } {
  const startAD = fyThai - 544;
  const endAD = fyThai - 543;
  return {
    startDate: `${startAD}-10-01`,
    endDate: `${endAD}-09-30`,
  };
}

async function safeSingleNumber(
  pool: any,
  sql: string,
  params: any[] = []
): Promise<number> {
  try {
    const [rows]: any = await pool.query(sql, params);
    const firstRow = rows?.[0];
    if (!firstRow) return 0;
    const val = Object.values(firstRow)[0];
    return Number(val || 0);
  } catch {
    return 0;
  }
}

async function safePairNumbers(
  pool: any,
  sql: string,
  params: any[] = []
): Promise<{ num: number; den: number }> {
  try {
    const [rows]: any = await pool.query(sql, params);
    const r = rows?.[0];
    if (!r) return { num: 0, den: 0 };
    return {
      num: Number(r.num || 0),
      den: Number(r.den || 0),
    };
  } catch {
    return { num: 0, den: 0 };
  }
}

async function fetchHospitalTelemedByHospsub(
  startDate: string,
  endDate: string
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  try {
    const pool = getFacilityPool('11101');
    const [rows]: any = await pool.query(
      `SELECT
        COALESCE(NULLIF(TRIM(o.hospsub), ''), '11101') AS hospsub,
        COUNT(DISTINCT o.vn) AS cnt
      FROM ovst o
      LEFT JOIN opitemrece oi ON oi.vn = o.vn AND oi.icode = '3010908'
      LEFT JOIN telemedicine_list tl ON tl.vn = o.vn
      WHERE o.vstdate BETWEEN ? AND ?
        AND (o.ovstist = '17' OR oi.icode IS NOT NULL OR tl.vn IS NOT NULL)
      GROUP BY COALESCE(NULLIF(TRIM(o.hospsub), ''), '11101')`,
      [startDate, endDate]
    );
    for (const r of rows || []) {
      const code = String(r.hospsub || '').trim();
      if (code) result.set(code, Number(r.cnt || 0));
    }
  } catch (err: any) {
    console.error('[SHV Engine] Error querying 11101 telemed by hospsub:', err?.message);
  }
  return result;
}

async function computeFacilityIndicators(
  fac: FacilityConfig,
  startDate: string,
  endDate: string,
  fyThai: number
): Promise<{
  hospcode: string;
  online: boolean;
  error?: string;
  opdVisits: number;
  raw: Record<string, { num: number; den: number }>;
}> {
  const pool = getFacilityPool(fac.hospcode);
  try {
    // Quick ping first
    await pool.query('SELECT 1');

    // Run all 13 KPI queries concurrently on this facility's pool
    const [
      kpi1,
      kpi2,
      kpi3,
      kpi4,
      kpi5,
      kpi6,
      kpi7,
      kpi8,
      kpi9,
      kpi10,
      kpi11,
      opdVisits,
      telemedVisits,
    ] = await Promise.all([
      // 1. เด็กอายุ 0-5 ปี ได้รับการคัดกรองพัฒนาการ
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE
            WHEN EXISTS (
              SELECT 1 FROM person_wbc w
              JOIN person_wbc_nutrition wn ON wn.person_wbc_id = w.person_wbc_id
              WHERE w.person_id = p.person_id AND wn.nutrition_date BETWEEN ? AND ?
            ) OR EXISTS (
              SELECT 1 FROM person_wbc w
              JOIN person_wbc_service ws ON ws.person_wbc_id = w.person_wbc_id
              WHERE w.person_id = p.person_id AND ws.service_date BETWEEN ? AND ?
            ) OR EXISTS (
              SELECT 1 FROM ovst o
              JOIN ovstdiag od ON od.vn = o.vn
              WHERE o.hn = p.patient_hn AND o.vstdate BETWEEN ? AND ?
                AND od.icd10 IN ('Z001','Z134')
            ) THEN p.person_id END) AS num,
          COUNT(DISTINCT p.person_id) AS den
        FROM person p
        WHERE p.death != 'Y'
          AND p.house_regist_type_id IN ('1','3')
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) BETWEEN 0 AND 5`,
        [startDate, endDate, startDate, endDate, startDate, endDate, endDate]
      ),

      // 2. ผู้สูงอายุได้รับการคัดกรองสุขภาพ 9 ด้าน
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE
            WHEN EXISTS (
              SELECT 1 FROM ovst o
              JOIN pp_special ps ON ps.vn = o.vn
              WHERE o.hn = p.patient_hn AND o.vstdate BETWEEN ? AND ?
            ) OR EXISTS (
              SELECT 1 FROM ovst o
              JOIN ovstdiag od ON od.vn = o.vn
              WHERE o.hn = p.patient_hn AND o.vstdate BETWEEN ? AND ?
                AND od.icd10 IN ('Z138','Z000','Z139')
            ) THEN p.person_id END) AS num,
          COUNT(DISTINCT p.person_id) AS den
        FROM person p
        WHERE p.death != 'Y'
          AND p.house_regist_type_id IN ('1','3')
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) >= 60`,
        [startDate, endDate, startDate, endDate, endDate]
      ),

      // 3. หญิงตั้งครรภ์ได้รับการฝากครรภ์ครั้งแรก <= 12 สัปดาห์
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE WHEN min_ga > 0 AND min_ga <= 12 THEN person_anc_id END) AS num,
          COUNT(DISTINCT person_anc_id) AS den
        FROM (
          SELECT pa.person_anc_id, MIN(CAST(pas.pa_week AS UNSIGNED)) AS min_ga
          FROM person_anc pa
          LEFT JOIN person_anc_service pas ON pas.person_anc_id = pa.person_anc_id
          WHERE pa.anc_register_date BETWEEN ? AND ?
          GROUP BY pa.person_anc_id
        ) t`,
        [startDate, endDate]
      ),

      // 4. หญิงหลังคลอดได้รับการดูแลครบ 3 ครั้งตามเกณฑ์
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE WHEN care_cnt >= 3 THEN person_anc_id END) AS num,
          COUNT(DISTINCT person_anc_id) AS den
        FROM (
          SELECT pa.person_anc_id, COUNT(pc.person_anc_preg_care_id) AS care_cnt
          FROM person_anc pa
          LEFT JOIN person_anc_preg_care pc ON pc.person_anc_id = pa.person_anc_id
          WHERE pa.labor_date BETWEEN ? AND ?
          GROUP BY pa.person_anc_id
        ) t`,
        [startDate, endDate]
      ),

      // 5. เด็กอายุต่ำกว่า 1 ปี ได้รับวัคซีนครบชุด
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE
            WHEN (
              SELECT COUNT(DISTINCT wvd.wbc_vaccine_id)
              FROM person_wbc w
              JOIN person_wbc_service ws ON ws.person_wbc_id = w.person_wbc_id
              JOIN person_wbc_vaccine_detail wvd ON wvd.person_wbc_service_id = ws.person_wbc_service_id
              WHERE w.person_id = p.person_id
            ) >= 3 THEN p.person_id END) AS num,
          COUNT(DISTINCT p.person_id) AS den
        FROM person p
        WHERE p.death != 'Y'
          AND p.house_regist_type_id IN ('1','3')
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(MONTH, p.birthdate, ?) BETWEEN 6 AND 18`,
        [endDate]
      ),

      // 6. เด็กอายุต่ำกว่า 5 ปี ได้รับวัคซีนครบชุด
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE
            WHEN (
              SELECT COUNT(DISTINCT evl.epi_vaccine_id)
              FROM person_epi e
              JOIN person_epi_vaccine ev ON ev.person_epi_id = e.person_epi_id
              JOIN person_epi_vaccine_list evl ON evl.person_epi_vaccine_id = ev.person_epi_vaccine_id
              WHERE e.person_id = p.person_id
            ) >= 3 THEN p.person_id END) AS num,
          COUNT(DISTINCT p.person_id) AS den
        FROM person p
        WHERE p.death != 'Y'
          AND p.house_regist_type_id IN ('1','3')
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) BETWEEN 1 AND 5`,
        [endDate]
      ),

      // 7. ประชากรอายุมากกว่า 35 ปีขึ้นไป ได้รับการคัดกรองโรคเบาหวาน
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE
            WHEN EXISTS (
              SELECT 1 FROM person_dmht_screen_summary dmht
              WHERE dmht.person_id = p.person_id
                AND dmht.bdg_year = ?
                AND dmht.person_dm_screen_status_id IN (1, 2, 3)
            ) OR EXISTS (
              SELECT 1 FROM person_ncd pn
              JOIN person_ncd_screen pns ON pns.person_ncd_id = pn.person_ncd_id
              WHERE pn.person_id = p.person_id AND pns.person_ncd_screen_date BETWEEN ? AND ?
            ) OR EXISTS (
              SELECT 1 FROM ovst o
              JOIN ovstdiag od ON od.vn = o.vn
              WHERE o.hn = p.patient_hn AND o.vstdate BETWEEN ? AND ?
                AND od.icd10 = 'Z131'
            ) THEN p.person_id END) AS num,
          COUNT(DISTINCT p.person_id) AS den
        FROM person p
        WHERE p.death != 'Y'
          AND p.house_regist_type_id IN ('1','3')
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) >= 35
          AND (p.patient_hn IS NULL OR p.patient_hn NOT IN (SELECT hn FROM clinicmember WHERE clinic = '001'))`,
        [fyThai, startDate, endDate, startDate, endDate, endDate]
      ),

      // 8. ผู้ป่วยโรคเบาหวานควบคุมระดับน้ำตาลในเลือดได้ดี (HbA1c < 7% หรือ FBS 70-130)
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE
            WHEN latest_a1c IS NOT NULL AND latest_a1c > 0 AND latest_a1c < 7 THEN hn
            WHEN latest_a1c IS NULL AND latest_fbs IS NOT NULL AND latest_fbs BETWEEN 70 AND 130 THEN hn
          END) AS num,
          COUNT(DISTINCT hn) AS den
        FROM (
          SELECT
            cm.hn,
            SUBSTRING_INDEX(GROUP_CONCAT(CASE WHEN lo.lab_items_code IN (193, 198) AND lo.lab_order_result REGEXP '^[0-9]+(\\.[0-9]+)?$' THEN CAST(lo.lab_order_result AS DECIMAL(6,2)) END ORDER BY o.vstdate DESC), ',', 1) + 0 AS latest_a1c,
            SUBSTRING_INDEX(GROUP_CONCAT(CASE WHEN lo.lab_items_code IN (206, 295, 498) AND lo.lab_order_result REGEXP '^[0-9]+(\\.[0-9]+)?$' THEN CAST(lo.lab_order_result AS DECIMAL(6,2)) END ORDER BY o.vstdate DESC), ',', 1) + 0 AS latest_fbs
          FROM clinicmember cm
          JOIN ovst o ON o.hn = cm.hn AND o.vstdate BETWEEN ? AND ?
          JOIN lab_head lh ON lh.vn = o.vn
          JOIN lab_order lo ON lo.lab_order_number = lh.lab_order_number
            AND lo.lab_items_code IN (193, 198, 206, 295, 498)
          WHERE cm.clinic = '001'
          GROUP BY cm.hn
        ) t`,
        [startDate, endDate]
      ),

      // 9. ผู้ป่วยโรคความดันโลหิตสูงควบคุมความดันโลหิตได้ดี (< 140/90)
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE WHEN latest_bps > 0 AND latest_bps < 140 AND latest_bpd > 0 AND latest_bpd < 90 THEN hn END) AS num,
          COUNT(DISTINCT hn) AS den
        FROM (
          SELECT
            cm.hn,
            SUBSTRING_INDEX(GROUP_CONCAT(os.bps ORDER BY o.vstdate DESC), ',', 1) + 0 AS latest_bps,
            SUBSTRING_INDEX(GROUP_CONCAT(os.bpd ORDER BY o.vstdate DESC), ',', 1) + 0 AS latest_bpd
          FROM clinicmember cm
          JOIN ovst o ON o.hn = cm.hn AND o.vstdate BETWEEN ? AND ?
          JOIN opdscreen os ON os.vn = o.vn AND os.bps > 0 AND os.bpd > 0
          WHERE cm.clinic = '002'
          GROUP BY cm.hn
        ) t`,
        [startDate, endDate]
      ),

      // 10. เด็กอายุ 0-5 ปี ฟันดีไม่มีผุ
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE WHEN COALESCE(dc.dcaries, 0) = 0 AND COALESCE(dc.pcaries, 0) = 0 THEN o.hn END) AS num,
          COUNT(DISTINCT o.hn) AS den
        FROM dental_care dc
        JOIN ovst o ON o.vn = dc.vn AND o.vstdate BETWEEN ? AND ?
        JOIN patient pt ON pt.hn = o.hn
        WHERE TIMESTAMPDIFF(YEAR, pt.birthday, o.vstdate) BETWEEN 0 AND 5`,
        [startDate, endDate]
      ),

      // 11. เด็กอายุ 6-12 ปี ฟันดีไม่มีผุ
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE WHEN COALESCE(dc.pcaries, 0) = 0 THEN o.hn END) AS num,
          COUNT(DISTINCT o.hn) AS den
        FROM dental_care dc
        JOIN ovst o ON o.vn = dc.vn AND o.vstdate BETWEEN ? AND ?
        JOIN patient pt ON pt.hn = o.hn
        WHERE TIMESTAMPDIFF(YEAR, pt.birthday, o.vstdate) BETWEEN 6 AND 12`,
        [startDate, endDate]
      ),

      // 12 base: จำนวนครั้ง OPD ทั้งหมดของหน่วยบริการ
      safeSingleNumber(
        pool,
        `SELECT COUNT(*) AS cnt FROM ovst WHERE vstdate BETWEEN ? AND ?`,
        [startDate, endDate]
      ),

      // 13 base: จำนวนครั้ง Telemedicine ที่บันทึกในหน่วยบริการเอง (ไม่นับ Z718/Z719 ซึ่งเป็นคัดกรองผู้สูงอายุ)
      safeSingleNumber(
        pool,
        `SELECT COUNT(DISTINCT o.vn) AS cnt
        FROM ovst o
        LEFT JOIN telemedicine_list tl ON tl.vn = o.vn
        WHERE o.vstdate BETWEEN ? AND ?
          AND (o.ovstist = '17' OR tl.vn IS NOT NULL)`,
        [startDate, endDate]
      ),
    ]);

    return {
      hospcode: fac.hospcode,
      online: true,
      opdVisits,
      raw: {
        child_dev_0_5: kpi1,
        elderly_9_domains: kpi2,
        anc_before_12w: kpi3,
        postnatal_3_times: kpi4,
        vaccine_under_1: kpi5,
        vaccine_under_5: kpi6,
        dm_screen_35plus: kpi7,
        dm_controlled: kpi8,
        ht_controlled: kpi9,
        dental_caries_free_0_5: kpi10,
        dental_caries_free_6_12: kpi11,
        pcu_vs_hospital_ratio: { num: opdVisits, den: opdVisits },
        pcu_telemedicine: { num: telemedVisits, den: opdVisits },
      },
    };
  } catch (err: any) {
    console.error(`[SHV Engine] Error querying ${fac.hospcode} (${fac.name}):`, err?.message);
    return {
      hospcode: fac.hospcode,
      online: false,
      error: err?.message || 'Connection failed',
      opdVisits: 0,
      raw: {},
    };
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export class ShvEngine {
  static async computeFiscalYear(fyThai: number, forceRefresh = false): Promise<CachedFyResult> {
    const cached = fyCache.get(fyThai);
    if (!forceRefresh && cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      return cached;
    }

    const { startDate, endDate } = getFiscalYearDateRange(fyThai);
    const t0 = Date.now();
    console.log(`⚡ [SHV Engine] Querying 6 facilities for FY ${fyThai} (${startDate} .. ${endDate})...`);

    const [rawResults, telemedByHospsub] = await Promise.all([
      Promise.all(FACILITIES.map((fac) => computeFacilityIndicators(fac, startDate, endDate, fyThai))),
      fetchHospitalTelemedByHospsub(startDate, endDate),
    ]);

    // Compute total OPD visits for Hospital (11101) and all PCUs
    const hospitalRes = rawResults.find((r) => r.hospcode === '11101');
    const hospitalOpd = hospitalRes?.opdVisits || 0;
    const pcuCount = FACILITIES.filter((f) => f.type === 'PCU').length || 5;
    const totalPcuOpd = rawResults
      .filter((r) => r.hospcode !== '11101')
      .reduce((acc, r) => acc + r.opdVisits, 0);

    const facilities: FacilitySummary[] = FACILITIES.map((fac) => {
      const res = rawResults.find((r) => r.hospcode === fac.hospcode)!;
      const metrics: IndicatorMetric[] = SHV_INDICATORS.map((def) => {
        let num = res.raw[def.id]?.num || 0;
        let den = res.raw[def.id]?.den || 0;

        // Special formula for Indicator #12: PCU visits vs Hospital visits
        if (def.id === 'pcu_vs_hospital_ratio') {
          if (fac.type === 'PCU') {
            // Compare this PCU's visits against average hospital share (hospitalOpd / 5) + this PCU
            const hospitalShare = Math.round(hospitalOpd / pcuCount);
            num = res.opdVisits;
            den = res.opdVisits + hospitalShare;
          } else {
            // For Hospital view, show overall CUP PCU vs Hospital ratio
            num = totalPcuOpd;
            den = totalPcuOpd + hospitalOpd;
          }
        }

        // Special formula for Indicator #13: Telemedicine recorded in 11101 by hospsub (+ any native PCU telemed)
        if (def.id === 'pcu_telemedicine') {
          const fromHospital = telemedByHospsub.get(fac.hospcode) || 0;
          if (fac.type === 'PCU') {
            num = (res.raw[def.id]?.num || 0) + fromHospital;
          } else {
            num = fromHospital;
          }
          den = res.opdVisits;
        }

        const percent = den > 0 ? round2((num / den) * 100) : 0;
        const passed = den > 0 && percent >= def.targetPercent;

        return {
          ...def,
          numerator: num,
          denominator: den,
          percent,
          passed,
        };
      });

      const passedCount = metrics.filter((m) => m.passed).length;
      return {
        hospcode: fac.hospcode,
        name: fac.name,
        shortName: fac.shortName,
        subdistrict: fac.subdistrict,
        type: fac.type,
        online: res.online,
        error: res.error,
        opdVisits: res.opdVisits,
        passedCount,
        totalIndicators: SHV_INDICATORS.length,
        passRate: round2((passedCount / SHV_INDICATORS.length) * 100),
        metrics,
      };
    });

    console.log(
      `✅ [SHV Engine] FY ${fyThai} completed in ${Date.now() - t0}ms (Online: ${facilities.filter((f) => f.online).length}/${facilities.length})`
    );

    const fresh: CachedFyResult = {
      cachedAt: Date.now(),
      startDate,
      endDate,
      facilities,
    };
    fyCache.set(fyThai, fresh);
    return fresh;
  }

  static async getDashboard(
    fyThai: number,
    hospcode = 'ALL',
    forceRefresh = false
  ): Promise<ShvDashboardResponse> {
    const data = await this.computeFiscalYear(fyThai, forceRefresh);
    const totalFacilities = data.facilities.length;
    const onlineFacilities = data.facilities.filter((f) => f.online).length;

    let indicators: IndicatorMetric[];

    if (hospcode && hospcode !== 'ALL') {
      const targetFac = data.facilities.find((f) => f.hospcode === hospcode);
      if (targetFac) {
        indicators = targetFac.metrics.map((m) => {
          const passedFacs = data.facilities.filter(
            (f) => f.metrics.find((fm) => fm.id === m.id)?.passed
          ).length;
          return {
            ...m,
            passedFacilitiesCount: passedFacs,
            totalFacilitiesCount: totalFacilities,
          };
        });
      } else {
        indicators = [];
      }
    } else {
      // Aggregate CUP level across all 6 facilities
      const hospitalOpd = data.facilities.find((f) => f.hospcode === '11101')?.opdVisits || 0;
      const pcuFacilities = data.facilities.filter((f) => f.type === 'PCU');
      const totalPcuOpd = pcuFacilities.reduce((s, f) => s + f.opdVisits, 0);

      indicators = SHV_INDICATORS.map((def) => {
        let num = 0;
        let den = 0;

        if (def.id === 'pcu_vs_hospital_ratio') {
          num = totalPcuOpd;
          den = totalPcuOpd + hospitalOpd;
        } else if (def.id === 'pcu_telemedicine') {
          // Indicator 13 is specifically Telemedicine in รพ.สต. (PCUs)
          for (const f of pcuFacilities) {
            const fm = f.metrics.find((m) => m.id === def.id);
            if (fm) {
              num += fm.numerator;
              den += fm.denominator;
            }
          }
        } else {
          for (const f of data.facilities) {
            const fm = f.metrics.find((m) => m.id === def.id);
            if (fm) {
              num += fm.numerator;
              den += fm.denominator;
            }
          }
        }

        const percent = den > 0 ? round2((num / den) * 100) : 0;
        const passed = den > 0 && percent >= def.targetPercent;
        const passedFacilitiesCount = data.facilities.filter(
          (f) => f.metrics.find((fm) => fm.id === def.id)?.passed
        ).length;

        return {
          ...def,
          numerator: num,
          denominator: den,
          percent,
          passed,
          passedFacilitiesCount,
          totalFacilitiesCount: totalFacilities,
        };
      });
    }

    const passedList = indicators.filter((i) => i.passed);
    const failedList = indicators.filter((i) => !i.passed);

    return {
      fiscalYear: fyThai,
      startDate: data.startDate,
      endDate: data.endDate,
      generatedAt: new Date(data.cachedAt).toISOString(),
      selectedHospcode: hospcode || 'ALL',
      onlineFacilities,
      totalFacilities,
      summary: {
        passedCount: passedList.length,
        failedCount: failedList.length,
        totalIndicators: indicators.length,
        passRate: indicators.length > 0 ? round2((passedList.length / indicators.length) * 100) : 0,
        passedList,
        failedList,
      },
      indicators,
      facilities: data.facilities,
    };
  }

  static async exportExcel(fyThai: number): Promise<Buffer> {
    const dashboard = await this.getDashboard(fyThai, 'ALL', false);
    const wb = XLSX.utils.book_new();

    // Sheet 1: ภาพรวม 13 ตัวชี้วัด (CUP)
    const summaryRows = dashboard.indicators.map((m) => ({
      'ลำดับ': m.no,
      'ชื่อตัวชี้วัด': m.name,
      'ร้อยละเป้าหมาย': m.targetLabel,
      'ผลงาน (ตัวตั้ง)': m.numerator,
      'เป้าหมาย (ตัวหาร)': m.denominator,
      'ร้อยละผลงาน': m.percent,
      'หน่วยบริการที่ผ่าน (/6)': `${m.passedFacilitiesCount || 0}/${m.totalFacilitiesCount || 6}`,
      'ผลการประเมิน': m.passed ? 'ผ่าน' : 'ไม่ผ่าน',
    }));
    const ws1 = XLSX.utils.json_to_sheet(summaryRows);
    ws1['!cols'] = [
      { wch: 8 },
      { wch: 52 },
      { wch: 15 },
      { wch: 16 },
      { wch: 16 },
      { wch: 14 },
      { wch: 20 },
      { wch: 12 },
    ];
    XLSX.utils.book_append_sheet(wb, ws1, `ภาพรวม_SHV_${fyThai}`);

    // Sheet 2: แยกรายหน่วยบริการ (Matrix)
    const matrixRows = SHV_INDICATORS.map((def) => {
      const row: Record<string, any> = {
        'ลำดับ': def.no,
        'ตัวชี้วัด': def.shortName,
        'เป้าหมาย (%)': def.targetLabel,
      };
      for (const f of dashboard.facilities) {
        const fm = f.metrics.find((m) => m.id === def.id);
        row[`${f.shortName} (%)`] = fm ? fm.percent : 0;
        row[`${f.shortName} (ผล/เป้า)`] = fm ? `${fm.numerator}/${fm.denominator}` : '0/0';
      }
      return row;
    });
    const ws2 = XLSX.utils.json_to_sheet(matrixRows);
    ws2['!cols'] = [{ wch: 8 }, { wch: 32 }, { wch: 13 }, ...dashboard.facilities.flatMap(() => [{ wch: 16 }, { wch: 18 }])];
    XLSX.utils.book_append_sheet(wb, ws2, `แยกหน่วยบริการ_${fyThai}`);

    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }
}
