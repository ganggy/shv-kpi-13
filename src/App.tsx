import React, { useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Building2,
  CheckCircle2,
  Database,
  Download,
  Info,
  LayoutGrid,
  Phone,
  RefreshCw,
  Search,
  Server,
  Target,
  Users,
  Wifi,
  WifiOff,
  XCircle,
} from 'lucide-react';
import { CallListResponse, FacilityHealth, IndicatorMetric, ShvDashboardResponse } from './types';

const ICON_MAP: Record<string, string> = {
  child_dev: '👧🧒',
  elderly: '👵👴',
  anc: '🤰',
  postnatal: '👩‍🍼',
  vaccine_1: '👶',
  vaccine_5: '💉',
  dm_screen: '🩸',
  dm_control: '🩺',
  ht_control: '❤️‍🩹',
  dental_0_5: '🦷',
  dental_6_12: '😁',
  ratio: '🏥',
  telemed: '💻',
};

function DonutChart({ percent, passed, total }: { percent: number; passed: number; total: number }) {
  const radius = 52;
  const stroke = 14;
  const norm = radius - stroke / 2;
  const circ = 2 * Math.PI * norm;
  const dashOffset = circ - (Math.min(100, Math.max(0, percent)) / 100) * circ;

  return (
    <div style={{ position: 'relative', width: 126, height: 126, flexShrink: 0 }}>
      <svg width="126" height="126" viewBox="0 0 126 126" style={{ transform: 'rotate(-90deg)' }}>
        <circle cx="63" cy="63" r={norm} fill="none" stroke="#e2e8f0" strokeWidth={stroke} />
        <circle
          cx="63"
          cy="63"
          r={norm}
          fill="none"
          stroke={percent >= 70 ? '#16a34a' : percent >= 40 ? '#22c55e' : '#eab308'}
          strokeWidth={stroke}
          strokeDasharray={circ}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          style={{ transition: 'stroke-dashoffset 0.5s ease' }}
        />
      </svg>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          textAlign: 'center',
        }}
      >
        <span style={{ fontSize: '1.2rem', fontWeight: 800, color: '#0f172a', lineHeight: 1.1 }}>
          {percent.toFixed(1)}%
        </span>
        <span style={{ fontSize: '0.72rem', color: '#475569', fontWeight: 600 }}>
          ({passed}/{total} ผ่าน)
        </span>
      </div>
    </div>
  );
}

export default function App() {
  const [fy, setFy] = useState<number>(2569);
  const [selectedHospcode, setSelectedHospcode] = useState<string>('ALL');
  const [activeTab, setActiveTab] = useState<'overview' | 'matrix' | 'calllist' | 'network'>('overview');
  const [data, setData] = useState<ShvDashboardResponse | null>(null);
  const [healthList, setHealthList] = useState<FacilityHealth[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingHealth, setLoadingHealth] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [selectedFormula, setSelectedFormula] = useState<IndicatorMetric | null>(null);

  // Call List states
  const [callIndicatorId, setCallIndicatorId] = useState<string>('child_dev_0_5');
  const [callHospcode, setCallHospcode] = useState<string>('ALL');
  const [callStatus, setCallStatus] = useState<'unserved' | 'served' | 'all'>('unserved');
  const [callSearch, setCallSearch] = useState<string>('');
  const [callSearchInput, setCallSearchInput] = useState<string>('');
  const [callPage, setCallPage] = useState<number>(1);
  const [callData, setCallData] = useState<CallListResponse | null>(null);
  const [loadingCallList, setLoadingCallList] = useState<boolean>(false);

  const openCallList = (indicatorId: string, hospcode = selectedHospcode) => {
    setCallIndicatorId(indicatorId);
    setCallHospcode(hospcode);
    setCallStatus('unserved');
    setCallSearch('');
    setCallSearchInput('');
    setCallPage(1);
    setActiveTab('calllist');
  };

  const loadCallList = async (
    indId = callIndicatorId,
    targetFy = fy,
    hosp = callHospcode,
    st = callStatus,
    q = callSearch,
    pg = callPage
  ) => {
    setLoadingCallList(true);
    try {
      const qs = new URLSearchParams({
        indicatorId: indId,
        fy: String(targetFy),
        hospcode: hosp,
        status: st,
        search: q,
        page: String(pg),
        limit: '50',
      });
      const res = await fetch(`/api/shv/call-list?${qs.toString()}`);
      const json = await res.json();
      if (json.success) {
        setCallData(json.data);
      }
    } catch (err) {
      console.error('Failed to load call list:', err);
    } finally {
      setLoadingCallList(false);
    }
  };

  const loadDashboard = async (targetFy = fy, hospcode = selectedHospcode, refresh = false) => {
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams({
        fy: String(targetFy),
        hospcode,
        ...(refresh ? { refresh: '1' } : {}),
      });
      const res = await fetch(`/api/shv/summary?${qs.toString()}`);
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'ไม่สามารถโหลดข้อมูลได้');
      }
      setData(json.data);
    } catch (err: any) {
      setError(err?.message || 'เกิดข้อผิดพลาดในการเชื่อมต่อ');
    } finally {
      setLoading(false);
    }
  };

  const loadHealth = async () => {
    setLoadingHealth(true);
    try {
      const res = await fetch('/api/shv/facilities');
      const json = await res.json();
      if (json.success) setHealthList(json.data);
    } finally {
      setLoadingHealth(false);
    }
  };

  useEffect(() => {
    loadDashboard(fy, selectedHospcode, false);
  }, [fy, selectedHospcode]);

  useEffect(() => {
    if (activeTab === 'network' && healthList.length === 0) {
      loadHealth();
    }
  }, [activeTab]);

  useEffect(() => {
    if (activeTab === 'calllist') {
      loadCallList(callIndicatorId, fy, callHospcode, callStatus, callSearch, callPage);
    }
  }, [activeTab, callIndicatorId, fy, callHospcode, callStatus, callSearch, callPage]);

  const currentFacilityName =
    selectedHospcode === 'ALL'
      ? 'ภาพรวมระดับอำเภอ (CUP โคกศรีสุพรรณ 6 หน่วยบริการ)'
      : data?.facilities.find((f) => f.hospcode === selectedHospcode)?.name || selectedHospcode;

  return (
    <div className="shv-container">
      {/* Hero Banner - Sakon Nakhon SHV 1-69 Style */}
      <header className="hero-banner">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
            <div
              style={{
                width: 56,
                height: 56,
                borderRadius: '14px',
                background: 'rgba(255,255,255,0.16)',
                border: '2px solid rgba(251,191,36,0.75)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <Activity size={30} color="#fde047" />
            </div>
            <div>
              <div style={{ fontSize: '0.78rem', color: '#bae6fd', fontWeight: 500, letterSpacing: '0.02em' }}>
                สำนักงานสาธารณสุขจังหวัดสกลนคร • เครือข่าย CUP โรงพยาบาลโคกศรีสุพรรณ (11101)
              </div>
              <h1 style={{ fontSize: '1.55rem', fontWeight: 800, margin: '0.15rem 0 0.35rem', lineHeight: 1.2 }}>
                สรุปผลการดำเนินงานตัวชี้วัดสุขภาพ จังหวัดสกลนคร
              </h1>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                <span className="hero-badge-gold">
                  <BarChart3 size={16} /> จำนวน 13 ตัวชี้วัด (SHV 1-{String(fy).slice(-2)})
                </span>
                {data && (
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.35rem',
                      fontSize: '0.78rem',
                      background: 'rgba(15, 23, 42, 0.35)',
                      padding: '0.28rem 0.7rem',
                      borderRadius: '999px',
                      border: '1px solid rgba(255,255,255,0.2)',
                    }}
                  >
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        background: data.onlineFacilities === data.totalFacilities ? '#4ade80' : '#fbbf24',
                      }}
                    />
                    เชื่อมโยงฐานข้อมูลสด {data.onlineFacilities}/{data.totalFacilities} หน่วยบริการ
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Right Controls */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <select
              value={fy}
              onChange={(e) => setFy(Number(e.target.value))}
              style={{
                padding: '0.45rem 0.85rem',
                borderRadius: '9px',
                border: '1.5px solid rgba(255,255,255,0.35)',
                background: 'rgba(15, 23, 42, 0.45)',
                color: 'white',
                fontFamily: 'inherit',
                fontWeight: 600,
                fontSize: '0.85rem',
                cursor: 'pointer',
              }}
            >
              <option value={2570} style={{ color: '#0f172a' }}>ปีงบประมาณ 2570 (1 ต.ค. 69 - ปัจจุบัน)</option>
              <option value={2569} style={{ color: '#0f172a' }}>ปีงบประมาณ 2569 (1 ต.ค. 68 - 30 ก.ย. 69)</option>
              <option value={2568} style={{ color: '#0f172a' }}>ปีงบประมาณ 2568 (1 ต.ค. 67 - 30 ก.ย. 68)</option>
            </select>

            <button
              className="btn btn-light"
              onClick={() => loadDashboard(fy, selectedHospcode, true)}
              disabled={loading}
              title="ดึงข้อมูลสดใหม่จากทุก รพ.สต. และ HOSxP"
            >
              <RefreshCw size={15} className={loading ? 'spin' : ''} />
              <span>รีเฟรชสด</span>
            </button>

            <a
              href={`/api/shv/export-excel?fy=${fy}`}
              className="btn btn-success"
              style={{ textDecoration: 'none' }}
            >
              <Download size={15} />
              <span>ส่งออก Excel</span>
            </a>
          </div>
        </div>
      </header>

      {/* Navigation Tabs */}
      <div className="tabs-row">
        <button
          className={`tab-btn ${activeTab === 'overview' ? 'active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          <Target size={16} />
          <span>สรุป 13 ตัวชี้วัด (SHV 1-{String(fy).slice(-2)})</span>
        </button>
        <button
          className={`tab-btn ${activeTab === 'matrix' ? 'active' : ''}`}
          onClick={() => setActiveTab('matrix')}
        >
          <LayoutGrid size={16} />
          <span>ตารางเปรียบเทียบ 6 หน่วยบริการ (Matrix)</span>
        </button>
        <button
          className={`tab-btn ${activeTab === 'calllist' ? 'active' : ''}`}
          onClick={() => setActiveTab('calllist')}
        >
          <Users size={16} />
          <span>บัญชีรายชื่อรายบุคคล (Call List)</span>
        </button>
        <button
          className={`tab-btn ${activeTab === 'network' ? 'active' : ''}`}
          onClick={() => setActiveTab('network')}
        >
          <Server size={16} />
          <span>สถานะเชื่อมโยงฐานข้อมูล รพ.สต.</span>
        </button>
      </div>

      {/* Facility Selector Bar (for Overview tab) */}
      {activeTab === 'overview' && (
        <div className="facility-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', color: '#1e40af', fontWeight: 700, fontSize: '0.84rem', marginRight: '0.35rem' }}>
            <Building2 size={16} />
            <span>เลือกหน่วยบริการ:</span>
          </div>

          <button
            className={`facility-pill ${selectedHospcode === 'ALL' ? 'active' : ''}`}
            onClick={() => setSelectedHospcode('ALL')}
          >
            <span>ภาพรวมทั้งอำเภอ (6 แห่ง)</span>
          </button>

          {data?.facilities.map((fac) => (
            <button
              key={fac.hospcode}
              className={`facility-pill ${selectedHospcode === fac.hospcode ? 'active' : ''}`}
              onClick={() => setSelectedHospcode(fac.hospcode)}
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  background: fac.online ? '#22c55e' : '#ef4444',
                }}
              />
              <span>{fac.shortName}</span>
              <span
                style={{
                  fontSize: '0.72rem',
                  padding: '0.08rem 0.4rem',
                  borderRadius: '6px',
                  background: selectedHospcode === fac.hospcode ? 'rgba(255,255,255,0.22)' : '#e2e8f0',
                  color: selectedHospcode === fac.hospcode ? 'white' : '#334155',
                }}
              >
                {fac.passedCount}/13
              </span>
            </button>
          ))}
        </div>
      )}

      {/* Error Box */}
      {error && (
        <div
          style={{
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#b91c1c',
            padding: '1rem',
            borderRadius: '12px',
            marginBottom: '1rem',
            fontWeight: 500,
          }}
        >
          ⚠️ {error}
        </div>
      )}

      {/* Loading State */}
      {loading && !data ? (
        <div className="card" style={{ padding: '4rem 1rem', textAlign: 'center', color: '#475569' }}>
          <RefreshCw size={36} className="spin" style={{ color: '#1d4ed8', marginBottom: '0.85rem' }} />
          <div style={{ fontSize: '1.1rem', fontWeight: 700, color: '#0f172a' }}>
            กำลังดึงข้อมูล 13 ตัวชี้วัดจากฐานข้อมูล รพ.โคกศรีสุพรรณ และ รพ.สต. 5 แห่ง...
          </div>
          <p style={{ fontSize: '0.84rem', marginTop: '0.35rem' }}>
            เชื่อมต่อสดผ่าน HOSxP & HOSxP-PCU เครือข่าย CUP 11101
          </p>
        </div>
      ) : data && activeTab === 'overview' ? (
        /* TAB 1: OVERVIEW DASHBOARD */
        <div className="shv-grid">
          {/* Left: 13 Indicators Table */}
          <div className="card">
            <div
              style={{
                padding: '0.8rem 1rem',
                background: '#f8fafc',
                borderBottom: '1px solid #e2e8f0',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '0.5rem',
              }}
            >
              <div style={{ fontWeight: 700, color: '#0b3d91', fontSize: '0.95rem' }}>
                📊 {currentFacilityName}
              </div>
              <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
                ช่วงข้อมูล: {data.startDate} ถึง {data.endDate} • อัปเดต: {new Date(data.generatedAt).toLocaleTimeString('th-TH')} น.
              </div>
            </div>

            <div className="shv-table-wrap">
              <table className="shv-table">
                <thead>
                  <tr>
                    <th style={{ width: 52 }}>ลำดับ</th>
                    <th style={{ textAlign: 'left', minWidth: 280 }}>ชื่อตัวชี้วัด</th>
                    <th style={{ width: 92 }}>ร้อยละเป้าหมาย</th>
                    <th style={{ width: 135 }}>ผลงาน / เป้า</th>
                    <th style={{ width: 96 }}>ร้อยละผลงาน</th>
                    <th style={{ width: 105 }}>{selectedHospcode === 'ALL' ? 'หน่วยผ่าน/6' : 'ผ่านระดับ CUP'}</th>
                    <th style={{ width: 105 }}>ผลการประเมิน</th>
                    <th style={{ width: 96 }}>รายชื่อคนไข้</th>
                  </tr>
                </thead>
                <tbody>
                  {data.indicators.map((m) => (
                    <tr key={m.id}>
                      <td style={{ textAlign: 'center', fontWeight: 700, color: '#1e3a8a', fontSize: '0.92rem' }}>
                        {m.no}
                      </td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                          <span style={{ fontSize: '1.25rem', width: 28, textAlign: 'center', flexShrink: 0 }}>
                            {ICON_MAP[m.iconKey] || '📌'}
                          </span>
                          <div style={{ flex: 1 }}>
                            <div
                              onClick={() => openCallList(m.id, selectedHospcode)}
                              style={{ fontWeight: 600, color: '#0f172a', lineHeight: 1.35, cursor: 'pointer' }}
                              title="คลิกเพื่อดูรายชื่อคนไข้รายบุคคล"
                            >
                              {m.name}
                              {m.no === 12 && selectedHospcode === '11101' && (
                                <span
                                  style={{
                                    display: 'inline-block',
                                    marginLeft: '0.4rem',
                                    fontSize: '0.68rem',
                                    fontWeight: 600,
                                    color: '#1e40af',
                                    background: '#eff6ff',
                                    border: '1px solid #bfdbfe',
                                    borderRadius: '999px',
                                    padding: '0.05rem 0.45rem',
                                    verticalAlign: 'middle',
                                  }}
                                >
                                  ภาพรวม CUP
                                </span>
                              )}
                              {m.no === 13 && selectedHospcode === 'ALL' && (
                                <span
                                  style={{
                                    display: 'inline-block',
                                    marginLeft: '0.4rem',
                                    fontSize: '0.68rem',
                                    fontWeight: 600,
                                    color: '#0f766e',
                                    background: '#f0fdfa',
                                    border: '1px solid #99f6e4',
                                    borderRadius: '999px',
                                    padding: '0.05rem 0.45rem',
                                    verticalAlign: 'middle',
                                  }}
                                >
                                  เฉพาะ 5 รพ.สต.
                                </span>
                              )}
                            </div>
                          </div>
                          <button
                            onClick={() => setSelectedFormula(m)}
                            title="ดูสูตรและเงื่อนไขการคำนวณ"
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: '#94a3b8',
                              cursor: 'pointer',
                              padding: 2,
                            }}
                          >
                            <Info size={15} />
                          </button>
                        </div>
                      </td>
                      <td style={{ textAlign: 'center', fontWeight: 700, color: '#1e293b' }}>
                        {m.targetLabel}
                      </td>
                      <td style={{ textAlign: 'center', fontSize: '0.78rem', color: '#475569', whiteSpace: 'nowrap' }}>
                        <strong>{m.numerator.toLocaleString()}</strong> / {m.denominator.toLocaleString()}{' '}
                        <span style={{ fontSize: '0.7rem', color: '#64748b' }}>{m.unit}</span>
                      </td>
                      <td
                        className={m.passed ? 'cell-pass' : 'cell-fail'}
                        style={{ textAlign: 'center', fontSize: '0.95rem' }}
                      >
                        {m.percent.toFixed(2)}
                      </td>
                      <td style={{ textAlign: 'center', fontWeight: 700, color: '#334155' }}>
                        {m.passedFacilitiesCount ?? 0}/{m.totalFacilitiesCount ?? 6}
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        {m.passed ? (
                          <span className="badge-pass">
                            <CheckCircle2 size={14} /> ผ่าน
                          </span>
                        ) : (
                          <span className="badge-fail">
                            <XCircle size={14} /> ไม่ผ่าน
                          </span>
                        )}
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <button
                          onClick={() => openCallList(m.id, selectedHospcode)}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.28rem',
                            background: '#eff6ff',
                            color: '#1d4ed8',
                            border: '1px solid #bfdbfe',
                            borderRadius: '8px',
                            padding: '0.28rem 0.6rem',
                            fontSize: '0.76rem',
                            fontWeight: 700,
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                          }}
                        >
                          <Users size={13} />
                          <span>รายชื่อ</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Right Column: Summary Panel */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {/* Summary Donut Card */}
            <div className="card" style={{ border: '2px solid #93c5fd' }}>
              <div
                style={{
                  background: 'linear-gradient(90deg, #0b3d91 0%, #1d4ed8 100%)',
                  color: 'white',
                  padding: '0.7rem 1rem',
                  fontWeight: 700,
                  fontSize: '0.95rem',
                  textAlign: 'center',
                }}
              >
                📋 {selectedHospcode === 'ALL' ? 'ภาพรวมระดับอำเภอ (CUP)' : 'ภาพรวมหน่วยบริการที่เลือก'}
              </div>
              <div style={{ padding: '1.15rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem' }}>
                <div>
                  <div style={{ fontSize: '0.88rem', color: '#475569', fontWeight: 600 }}>ผ่านเกณฑ์</div>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.35rem', marginTop: '0.2rem' }}>
                    <span style={{ fontSize: '2.2rem', fontWeight: 800, color: '#15803d', lineHeight: 1 }}>
                      {data.summary.passedCount}
                    </span>
                    <span style={{ fontSize: '0.95rem', fontWeight: 600, color: '#334155' }}>
                      จาก {data.summary.totalIndicators} ตัวชี้วัด
                    </span>
                  </div>
                  <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '0.35rem' }}>
                    ไม่ผ่านเกณฑ์ {data.summary.failedCount} ตัวชี้วัด
                  </div>
                </div>
                <DonutChart
                  percent={data.summary.passRate}
                  passed={data.summary.passedCount}
                  total={data.summary.totalIndicators}
                />
              </div>
            </div>

            {/* Passed Indicators List */}
            <div className="card" style={{ border: '1.5px solid #86efac', background: '#f0fdf4' }}>
              <div
                style={{
                  background: '#16a34a',
                  color: 'white',
                  padding: '0.6rem 0.9rem',
                  fontWeight: 700,
                  fontSize: '0.88rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                }}
              >
                <CheckCircle2 size={17} />
                <span>ตัวชี้วัดที่ผ่านเกณฑ์ ({data.summary.passedCount} ตัวชี้วัด)</span>
              </div>
              <div style={{ padding: '0.85rem 1rem', fontSize: '0.82rem', color: '#14532d' }}>
                {data.summary.passedList.length === 0 ? (
                  <div style={{ color: '#64748b' }}>ยังไม่มีตัวชี้วัดที่ผ่านเกณฑ์</div>
                ) : (
                  <ul style={{ listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                    {data.summary.passedList.map((m) => (
                      <li key={m.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '0.4rem' }}>
                        <span>
                          • <strong>ลำดับ {m.no}</strong> {m.shortName}
                        </span>
                        <strong style={{ color: '#15803d', whiteSpace: 'nowrap' }}>{m.percent.toFixed(1)}%</strong>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {/* Failed Indicators List */}
            <div className="card" style={{ border: '1.5px solid #fca5a5', background: '#fef2f2' }}>
              <div
                style={{
                  background: '#dc2626',
                  color: 'white',
                  padding: '0.6rem 0.9rem',
                  fontWeight: 700,
                  fontSize: '0.88rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                }}
              >
                <XCircle size={17} />
                <span>ตัวชี้วัดที่ไม่ผ่านเกณฑ์ ({data.summary.failedCount} ตัวชี้วัด)</span>
              </div>
              <div style={{ padding: '0.85rem 1rem', fontSize: '0.82rem', color: '#7f1d1d' }}>
                {data.summary.failedList.length === 0 ? (
                  <div style={{ color: '#15803d', fontWeight: 600 }}>🎉 ผ่านเกณฑ์ครบทั้ง 13 ตัวชี้วัด!</div>
                ) : (
                  <>
                    <div style={{ fontWeight: 700, marginBottom: '0.45rem' }}>
                      • ลำดับ {data.summary.failedList.map((m) => m.no).join(', ')}
                    </div>
                    <ul style={{ listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                      {data.summary.failedList.map((m) => (
                        <li key={m.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '0.4rem' }}>
                          <span>
                            - {m.no}. {m.shortName}
                          </span>
                          <span style={{ fontWeight: 700, color: '#b91c1c', whiteSpace: 'nowrap' }}>
                            {m.percent.toFixed(1)}% (เป้า {m.targetLabel})
                          </span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : data && activeTab === 'matrix' ? (
        /* TAB 2: FACILITY COMPARISON MATRIX */
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
          {/* Facility Ranking Cards */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.85rem' }}>
            {[...data.facilities]
              .sort((a, b) => b.passedCount - a.passedCount)
              .map((fac, idx) => (
                <div
                  key={fac.hospcode}
                  className="card"
                  onClick={() => {
                    setSelectedHospcode(fac.hospcode);
                    setActiveTab('overview');
                  }}
                  style={{
                    padding: '1rem',
                    cursor: 'pointer',
                    borderTop: `4px solid ${fac.online ? '#1d4ed8' : '#ef4444'}`,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                    <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#1e40af', background: '#dbeafe', padding: '0.15rem 0.5rem', borderRadius: '6px' }}>
                      #{idx + 1} • {fac.hospcode}
                    </span>
                    <span style={{ fontSize: '0.72rem', color: fac.online ? '#16a34a' : '#dc2626', fontWeight: 600 }}>
                      {fac.online ? '● Online' : '● Offline'}
                    </span>
                  </div>
                  <div style={{ fontWeight: 700, fontSize: '0.92rem', color: '#0f172a' }}>{fac.shortName}</div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b', marginBottom: '0.6rem' }}>{fac.subdistrict}</div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                    <span style={{ fontSize: '1.3rem', fontWeight: 800, color: '#15803d' }}>
                      {fac.passedCount}/13 <span style={{ fontSize: '0.75rem', fontWeight: 500, color: '#64748b' }}>ผ่าน</span>
                    </span>
                    <span style={{ fontSize: '0.78rem', fontWeight: 600, color: '#475569' }}>
                      OPD {fac.opdVisits.toLocaleString()} ครั้ง
                    </span>
                  </div>
                </div>
              ))}
          </div>

          {/* 13x6 Comparison Table */}
          <div className="card">
            <div style={{ padding: '0.9rem 1.1rem', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', fontWeight: 700, color: '#0b3d91' }}>
              🏥 ตารางเปรียบเทียบผลงาน 13 ตัวชี้วัด แยกรายหน่วยบริการ (ปีงบประมาณ {fy}) — คลิกชื่อหน่วยบริการเพื่อดูรายละเอียด
            </div>
            <div className="shv-table-wrap">
              <table className="shv-table">
                <thead>
                  <tr>
                    <th style={{ width: 45 }}>#</th>
                    <th style={{ textAlign: 'left', minWidth: 220 }}>ตัวชี้วัด</th>
                    <th style={{ width: 65 }}>เป้า</th>
                    {data.facilities.map((f) => (
                      <th
                        key={f.hospcode}
                        onClick={() => {
                          setSelectedHospcode(f.hospcode);
                          setActiveTab('overview');
                        }}
                        style={{ cursor: 'pointer', minWidth: 115 }}
                      >
                        <div>{f.shortName}</div>
                        <div style={{ fontSize: '0.7rem', fontWeight: 400, opacity: 0.85 }}>({f.hospcode})</div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.indicators.map((ind) => (
                    <tr key={ind.id}>
                      <td style={{ textAlign: 'center', fontWeight: 700 }}>{ind.no}</td>
                      <td style={{ fontWeight: 600, color: '#0f172a' }}>
                        {ICON_MAP[ind.iconKey]} {ind.shortName}
                      </td>
                      <td style={{ textAlign: 'center', fontWeight: 700 }}>{ind.targetLabel}</td>
                      {data.facilities.map((f) => {
                        const fm = f.metrics.find((m) => m.id === ind.id);
                        if (!fm) return <td key={f.hospcode} style={{ textAlign: 'center' }}>-</td>;
                        return (
                          <td
                            key={f.hospcode}
                            className={fm.passed ? 'cell-pass' : 'cell-fail'}
                            onClick={() => openCallList(ind.id, f.hospcode)}
                            style={{ textAlign: 'center', cursor: 'pointer' }}
                            title={`คลิกดูรายชื่อคนไข้ — ${f.shortName}: ${fm.numerator.toLocaleString()} / ${fm.denominator.toLocaleString()} ${fm.unit}`}
                          >
                            <div style={{ fontSize: '0.9rem' }}>{fm.percent.toFixed(1)}%</div>
                            <div style={{ fontSize: '0.68rem', fontWeight: 500, opacity: 0.85 }}>
                              ({fm.numerator.toLocaleString()}/{fm.denominator.toLocaleString()} {fm.unit})
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : data && activeTab === 'calllist' ? (
        /* TAB 3: PATIENT CALL LIST */
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {/* Filter & Action Card */}
          <div className="card" style={{ padding: '1.15rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
              <div>
                <h2 style={{ fontSize: '1.1rem', fontWeight: 800, color: '#0b3d91', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                  <Users size={20} /> บัญชีรายชื่อคนไข้รายบุคคล (SHV Call List)
                </h2>
                <p style={{ fontSize: '0.8rem', color: '#64748b' }}>
                  ดึงรายชื่อตรงจากฐาน HOSxP และ รพ.สต. เครือข่าย พร้อมบ้านเลขที่ หมู่ที่ เบอร์โทร เพื่อลงพื้นที่ติดตาม
                </p>
              </div>
              <a
                href={`/api/shv/call-list/export?indicatorId=${encodeURIComponent(callIndicatorId)}&fy=${fy}&hospcode=${encodeURIComponent(callHospcode)}&status=${callStatus}`}
                className="btn btn-success"
                style={{ textDecoration: 'none' }}
              >
                <Download size={15} />
                <span>ดาวน์โหลด Excel (.xlsx) เพื่อลงพื้นที่</span>
              </a>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '0.85rem', alignItems: 'end' }}>
              {/* Indicator Selector */}
              <div>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '0.28rem' }}>
                  เลือกตัวชี้วัด (1–13):
                </label>
                <select
                  value={callIndicatorId}
                  onChange={(e) => {
                    setCallIndicatorId(e.target.value);
                    setCallPage(1);
                  }}
                  style={{
                    width: '100%',
                    padding: '0.5rem 0.7rem',
                    borderRadius: '9px',
                    border: '1.5px solid #cbd5e1',
                    fontFamily: 'inherit',
                    fontSize: '0.84rem',
                    fontWeight: 600,
                    background: '#f8fafc',
                  }}
                >
                  {data.indicators.map((ind) => (
                    <option key={ind.id} value={ind.id}>
                      {ind.no}. {ind.shortName} (เป้า {ind.targetLabel})
                    </option>
                  ))}
                </select>
              </div>

              {/* Facility Selector */}
              <div>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '0.28rem' }}>
                  หน่วยบริการ / รพ.สต.:
                </label>
                <select
                  value={callHospcode}
                  onChange={(e) => {
                    setCallHospcode(e.target.value);
                    setCallPage(1);
                  }}
                  style={{
                    width: '100%',
                    padding: '0.5rem 0.7rem',
                    borderRadius: '9px',
                    border: '1.5px solid #cbd5e1',
                    fontFamily: 'inherit',
                    fontSize: '0.84rem',
                    fontWeight: 600,
                    background: '#f8fafc',
                  }}
                >
                  <option value="ALL">ทั้งหมดใน CUP โคกศรีสุพรรณ (6 หน่วยบริการ)</option>
                  {data.facilities.map((f) => (
                    <option key={f.hospcode} value={f.hospcode}>
                      [{f.hospcode}] {f.name}
                    </option>
                  ))}
                </select>
              </div>

              {/* Status Tabs */}
              <div>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '0.28rem' }}>
                  สถานะผลการประเมิน:
                </label>
                <div style={{ display: 'flex', background: '#f1f5f9', padding: '0.22rem', borderRadius: '9px', border: '1px solid #e2e8f0' }}>
                  <button
                    onClick={() => {
                      setCallStatus('unserved');
                      setCallPage(1);
                    }}
                    style={{
                      flex: 1,
                      padding: '0.38rem 0.5rem',
                      borderRadius: '7px',
                      border: 'none',
                      fontSize: '0.78rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                      background: callStatus === 'unserved' ? '#dc2626' : 'transparent',
                      color: callStatus === 'unserved' ? 'white' : '#64748b',
                    }}
                  >
                    ติดตาม ({callData?.pendingTotal.toLocaleString() ?? '-'})
                  </button>
                  <button
                    onClick={() => {
                      setCallStatus('served');
                      setCallPage(1);
                    }}
                    style={{
                      flex: 1,
                      padding: '0.38rem 0.5rem',
                      borderRadius: '7px',
                      border: 'none',
                      fontSize: '0.78rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                      background: callStatus === 'served' ? '#16a34a' : 'transparent',
                      color: callStatus === 'served' ? 'white' : '#64748b',
                    }}
                  >
                    ผ่านแล้ว ({callData?.passedTotal.toLocaleString() ?? '-'})
                  </button>
                  <button
                    onClick={() => {
                      setCallStatus('all');
                      setCallPage(1);
                    }}
                    style={{
                      flex: 1,
                      padding: '0.38rem 0.5rem',
                      borderRadius: '7px',
                      border: 'none',
                      fontSize: '0.78rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                      background: callStatus === 'all' ? '#1d4ed8' : 'transparent',
                      color: callStatus === 'all' ? 'white' : '#64748b',
                    }}
                  >
                    ทั้งหมด
                  </button>
                </div>
              </div>

              {/* Search */}
              <div>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '0.28rem' }}>
                  ค้นหาชื่อ / HN / เลขบัตร / บ้านเลขที่:
                </label>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    setCallSearch(callSearchInput);
                    setCallPage(1);
                  }}
                  style={{ display: 'flex', gap: '0.35rem' }}
                >
                  <input
                    type="text"
                    value={callSearchInput}
                    onChange={(e) => setCallSearchInput(e.target.value)}
                    placeholder="พิมพ์ชื่อ, HN, บ้านเลขที่..."
                    style={{
                      flex: 1,
                      padding: '0.48rem 0.7rem',
                      borderRadius: '9px',
                      border: '1.5px solid #cbd5e1',
                      fontFamily: 'inherit',
                      fontSize: '0.84rem',
                    }}
                  />
                  <button type="submit" className="btn btn-primary" style={{ padding: '0.48rem 0.75rem' }}>
                    <Search size={15} />
                  </button>
                </form>
              </div>
            </div>
          </div>

          {/* Patient Table Card */}
          <div className="card">
            <div
              style={{
                padding: '0.85rem 1.1rem',
                background: '#f8fafc',
                borderBottom: '1px solid #e2e8f0',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '0.5rem',
              }}
            >
              <div>
                <div style={{ fontWeight: 700, color: '#0f172a', fontSize: '0.95rem' }}>
                  รายชื่อในระบบ ({callData?.total.toLocaleString() ?? 0} รายการ)
                </div>
                {callData && (
                  <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
                    ตัวชี้วัดที่ {callData.indicatorNo}: {callData.indicatorName} • หน้า {callData.page} / {Math.max(1, Math.ceil(callData.total / callData.limit))}
                  </div>
                )}
              </div>

              {callData && callData.total > callData.limit && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                  <button
                    className="btn"
                    style={{ background: '#e2e8f0', color: '#334155' }}
                    disabled={callPage <= 1 || loadingCallList}
                    onClick={() => setCallPage((p) => Math.max(1, p - 1))}
                  >
                    ก่อนหน้า
                  </button>
                  <span style={{ fontSize: '0.82rem', fontWeight: 600, color: '#475569' }}>
                    หน้า {callPage} / {Math.ceil(callData.total / callData.limit)}
                  </span>
                  <button
                    className="btn"
                    style={{ background: '#e2e8f0', color: '#334155' }}
                    disabled={callPage >= Math.ceil(callData.total / callData.limit) || loadingCallList}
                    onClick={() => setCallPage((p) => p + 1)}
                  >
                    ถัดไป
                  </button>
                </div>
              )}
            </div>

            {loadingCallList ? (
              <div style={{ padding: '3rem 1rem', textAlign: 'center', color: '#64748b' }}>
                <RefreshCw size={28} className="spin" style={{ color: '#1d4ed8', marginBottom: '0.5rem' }} />
                <div>กำลังดึงรายชื่อรายบุคคลจากฐานข้อมูลหน่วยบริการ...</div>
              </div>
            ) : !callData || callData.list.length === 0 ? (
              <div style={{ padding: '3rem 1rem', textAlign: 'center', color: '#94a3b8' }}>
                ไม่พบรายชื่อตามเงื่อนไขที่เลือก
              </div>
            ) : (
              <div className="shv-table-wrap">
                <table className="shv-table">
                  <thead>
                    <tr>
                      <th style={{ width: 50 }}>ลำดับ</th>
                      <th style={{ textAlign: 'left' }}>หน่วยบริการ</th>
                      <th>HN</th>
                      <th>เลขบัตร ปชช.</th>
                      <th style={{ textAlign: 'left', minWidth: 180 }}>ชื่อ - นามสกุล</th>
                      <th>อายุ / เพศ</th>
                      <th>บ้านเลขที่</th>
                      <th>หมู่ที่</th>
                      <th>เบอร์โทรศัพท์</th>
                      <th>สถานะ</th>
                      <th style={{ textAlign: 'left' }}>รายละเอียด / วันที่ล่าสุด</th>
                    </tr>
                  </thead>
                  <tbody>
                    {callData.list.map((pt, idx) => (
                      <tr key={`${pt.hospcode}-${pt.hn}-${idx}`}>
                        <td style={{ textAlign: 'center', color: '#94a3b8', fontSize: '0.78rem' }}>
                          {(callData.page - 1) * callData.limit + idx + 1}
                        </td>
                        <td style={{ fontWeight: 600, color: '#1e40af', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                          {pt.facilityName}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 700, color: '#0284c7' }}>{pt.hn}</td>
                        <td style={{ textAlign: 'center', fontFamily: 'monospace', fontSize: '0.8rem', color: '#475569' }}>
                          {pt.maskedCid}
                        </td>
                        <td style={{ fontWeight: 600, color: '#0f172a' }}>{pt.fullname}</td>
                        <td style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                          {pt.age} ปี ({pt.gender})
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 600, color: '#334155' }}>{pt.addrpart}</td>
                        <td style={{ textAlign: 'center', color: '#475569', whiteSpace: 'nowrap' }}>{pt.moo}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          {pt.tel !== '-' ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.28rem', color: '#0284c7', fontWeight: 600, fontSize: '0.82rem' }}>
                              <Phone size={13} /> {pt.tel}
                            </span>
                          ) : (
                            <span style={{ color: '#cbd5e1' }}>-</span>
                          )}
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          {pt.passed ? (
                            <span className="badge-pass" style={{ fontSize: '0.72rem', minWidth: 72 }}>ผ่านแล้ว</span>
                          ) : (
                            <span className="badge-fail" style={{ fontSize: '0.72rem', minWidth: 72 }}>ติดตาม</span>
                          )}
                        </td>
                        <td style={{ fontSize: '0.8rem', color: '#475569' }}>
                          <div>{pt.detail}</div>
                          {pt.serviceDate && pt.serviceDate !== '-' && (
                            <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>วันที่: {pt.serviceDate}</div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      ) : (
        /* TAB 4: NETWORK DB STATUS */
        <div className="card" style={{ padding: '1.25rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div>
              <h2 style={{ fontSize: '1.1rem', fontWeight: 700, color: '#0b3d91', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <Database size={20} /> สถานะการเชื่อมโยงฐานข้อมูลเครือข่าย รพ. และ รพ.สต. (6 หน่วยบริการ)
              </h2>
              <p style={{ fontSize: '0.8rem', color: '#64748b' }}>
                ดึงข้อมูลตรงจากฐาน HOSxP รพ.โคกศรีสุพรรณ และฐาน HOSxP-PCU ของ รพ.สต. ทั้ง 5 แห่งแบบ Real-time
              </p>
            </div>
            <button className="btn btn-primary" onClick={loadHealth} disabled={loadingHealth}>
              <RefreshCw size={15} className={loadingHealth ? 'spin' : ''} />
              <span>ทดสอบการเชื่อมต่อทั้งหมด</span>
            </button>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '0.9rem' }}>
            {(healthList.length > 0 ? healthList : data?.facilities || []).map((node: any) => (
              <div
                key={node.hospcode}
                style={{
                  border: `1.5px solid ${node.online ? '#bbf7d0' : '#fecaca'}`,
                  background: node.online ? '#f0fdf4' : '#fef2f2',
                  borderRadius: '12px',
                  padding: '1rem',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.4rem' }}>
                  <span style={{ fontWeight: 700, color: '#0f172a', fontSize: '0.95rem' }}>
                    [{node.hospcode}] {node.name}
                  </span>
                  {node.online ? (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', color: '#15803d', fontWeight: 700, fontSize: '0.78rem' }}>
                      <Wifi size={15} /> ONLINE
                    </span>
                  ) : (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', color: '#dc2626', fontWeight: 700, fontSize: '0.78rem' }}>
                      <WifiOff size={15} /> OFFLINE
                    </span>
                  )}
                </div>
                <div style={{ fontSize: '0.78rem', color: '#475569', display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                  <div>พื้นที่: {node.subdistrict}</div>
                  {node.host && (
                    <div>
                      Database: <code>{node.database}@{node.host}</code>
                    </div>
                  )}
                  {node.personCount !== undefined && (
                    <div>ประชากรในเขต (Type 1&3): <strong>{node.personCount.toLocaleString()}</strong> คน</div>
                  )}
                  {node.latencyMs !== undefined && (
                    <div>ความเร็วตอบสนอง: <strong>{node.latencyMs} ms</strong></div>
                  )}
                  {node.error && <div style={{ color: '#b91c1c' }}>Error: {node.error}</div>}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Formula Info Modal */}
      {selectedFormula && (
        <div
          onClick={() => setSelectedFormula(null)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15,23,42,0.55)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 100,
            padding: '1rem',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="card"
            style={{ maxWidth: 520, width: '100%', padding: '1.35rem' }}
          >
            <h3 style={{ color: '#0b3d91', fontSize: '1.05rem', marginBottom: '0.5rem' }}>
              ตัวชี้วัดที่ {selectedFormula.no}: {selectedFormula.name}
            </h3>
            <p style={{ fontSize: '0.86rem', color: '#334155', lineHeight: 1.6, marginBottom: '0.85rem' }}>
              <strong>นิยามและแหล่งข้อมูล SQL:</strong>
              <br />
              {selectedFormula.formulaDesc}
            </p>
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', background: '#f8fafc', padding: '0.75rem', borderRadius: '10px', fontSize: '0.85rem', marginBottom: '1rem' }}>
              <span>
                เป้าหมาย:{' '}
                <strong>
                  {selectedFormula.targetLabel.includes(':') || selectedFormula.targetLabel.includes('%')
                    ? selectedFormula.targetLabel
                    : `${selectedFormula.targetLabel}%`}
                </strong>
              </span>
              <span>
                ผลงาน:{' '}
                <strong>
                  {selectedFormula.numerator.toLocaleString()} / {selectedFormula.denominator.toLocaleString()} {selectedFormula.unit}
                </strong>{' '}
                ({selectedFormula.percent.toFixed(2)}%)
              </span>
            </div>
            <div style={{ textAlign: 'right' }}>
              <button className="btn btn-primary" onClick={() => setSelectedFormula(null)}>
                ปิดหน้าต่าง
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Footer */}
      <footer
        style={{
          marginTop: '1.5rem',
          background: 'linear-gradient(90deg, #0b2e78 0%, #1554b3 100%)',
          color: 'white',
          borderRadius: '14px',
          padding: '0.85rem 1.25rem',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.5rem',
          fontSize: '0.82rem',
          borderTop: '3px solid #fbbf24',
        }}
      >
        <div style={{ fontWeight: 700 }}>
          🎯 เป้าหมายสำคัญ : ประชาชนเข้าถึงบริการ และประชาชนสุขภาพที่ดี (CUP โรงพยาบาลโคกศรีสุพรรณ จ.สกลนคร)
        </div>
        <div style={{ opacity: 0.9 }}>
          แหล่งข้อมูล: HOSxP (11101) + HOSxP-PCU รพ.สต. 5 แห่ง • Server 192.168.2.202:3602
        </div>
      </footer>
    </div>
  );
}
