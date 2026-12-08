export interface IndicatorMetric {
  no: number;
  id: string;
  name: string;
  shortName: string;
  targetPercent: number;
  targetLabel: string;
  category: 'CHILD' | 'ELDERLY' | 'MCH' | 'NCD' | 'DENTAL' | 'SERVICE';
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

export interface FacilityHealth {
  hospcode: string;
  name: string;
  shortName: string;
  subdistrict: string;
  type: 'HOSPITAL' | 'PCU';
  host: string;
  database: string;
  online: boolean;
  latencyMs: number;
  personCount: number;
  error?: string;
  checkedAt: string;
}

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
