import { useMemo, useState } from 'react';
import { Copy, Download, Plus } from 'lucide-react';
import { api, errMsg } from '../lib/api';
import { fmtAgo, fmtDateTime } from '../lib/format';
import { useAuth, useData, usePoll } from '../lib/hooks';
import type { RouterItem } from '../lib/apiTypes';
import { Btn, cx, Empty, Field, Input, Loading, Modal, Notice, Panel, Pill, Select, Switch, tdCls, thCls, useToast, type Tone } from './ui';

export function SignalBars({ rssi }: { rssi: number | null }) {
  if (rssi === null) return <span className="text-ink-3">-</span>;
  const level = rssi >= -80 ? 4 : rssi >= -90 ? 3 : rssi >= -100 ? 2 : 1;
  return (
    <span className="inline-flex items-end gap-0.5" role="img" aria-label={`Tín hiệu ${rssi} dBm`}>
      {[1, 2, 3, 4].map((i) => <span key={i} className={cx('w-1 rounded-sm', i <= level ? 'bg-ink' : 'bg-line')} style={{ height: 4 + i * 3 }} />)}
    </span>
  );
}

const VENDORS = ['GL.iNet', 'Teltonika', 'Milesight', 'Cradlepoint', 'Raspberry Pi', 'Mini PC (Linux)', 'Khác'];

// Khung mẫu: ĐỊA CHỈ CHỈ LÀ VÍ DỤ, phải thay bằng bản đồ thanh ghi trong tài liệu Modbus của Autoflame
const REGISTER_TEMPLATE = [
  { key: 'o2Pct', address: 100, type: 'u16', scale: 0.01 },
  { key: 'coPpm', address: 101, type: 'u16', scale: 1 },
  { key: 'noxPpm', address: 102, type: 'u16', scale: 1 },
  { key: 'so2Ppm', address: 103, type: 'u16', scale: 1 },
  { key: 'flueTempC', address: 104, type: 's16', scale: 0.1 },
  { key: 'efficiencyPct', address: 105, type: 'u16', scale: 0.1 },
  { key: 'loadPct', address: 200, type: 'u16', scale: 0.1 },
  { key: 'fuelServoPct', address: 201, type: 'u16', scale: 0.1 },
  { key: 'airServoPct', address: 202, type: 'u16', scale: 0.1 },
  { key: 'errorCode', address: 210, type: 'u16', scale: 1 },
  { key: 'lockout', address: 211, type: 'u16', scale: 1 },
];

const copy = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
};

function roleOf(r: RouterItem): { label: string; tone: Tone } {
  if (!r.enabled) return { label: 'Vô hiệu hóa', tone: 'mute' };
  if (!r.boilerId) return { label: 'Chưa gán lò', tone: 'warn' };
  return r.isActive ? { label: 'Đang kết nối', tone: 'ok' } : { label: 'Dự phòng', tone: 'info' };
}

const STATUS: Record<RouterItem['status'], { label: string; tone: Tone }> = {
  ONLINE: { label: 'Trực tuyến', tone: 'ok' },
  OFFLINE: { label: 'Mất liên lạc', tone: 'crit' },
  UNKNOWN: { label: 'Chưa liên lạc', tone: 'mute' },
};

// ---------------------------------------------------------------------------
// Hiển thị khóa API đúng một lần + cấu hình sẵn để dán vào router
// ---------------------------------------------------------------------------
function KeyModal({ info, onClose }: { info: { name: string; apiKey: string } | null; onClose: () => void }) {
  const toast = useToast();
  if (!info) return null;
  const config = JSON.stringify(
    { server_url: window.location.origin, ingest_key: info.apiKey, remote_config: true, heartbeat_sec: 60, buffer_path: '/root/emissions_buffer.jsonl' },
    null,
    2
  );
  const doCopy = async (text: string, what: string) => toast((await copy(text)) ? `Đã sao chép ${what}.` : 'Trình duyệt không cho sao chép: hãy chọn và sao chép thủ công.', 'ok');
  const download = () => {
    const url = URL.createObjectURL(new Blob([config], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'config.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Modal open onClose={onClose} title={`Khóa API của ${info.name}`} wide>
      <div className="space-y-4">
        <Notice tone="warn">Khóa chỉ hiển thị <strong>một lần</strong>. Hãy sao chép ngay; nếu mất, cấp lại khóa (khóa cũ sẽ vô hiệu).</Notice>
        <div>
          <p className="mb-1 text-xs font-medium text-ink-2">Khóa API</p>
          <div className="flex gap-2">
            <code className="num block min-w-0 flex-1 break-all rounded border border-line bg-panel-2 px-2.5 py-2 text-sm">{info.apiKey}</code>
            <Btn onClick={() => void doCopy(info.apiKey, 'khóa API')} aria-label="Sao chép khóa"><Copy className="size-4" aria-hidden /></Btn>
          </div>
        </div>
        <div>
          <p className="mb-1 flex items-center justify-between text-xs font-medium text-ink-2">
            <span>config.json cho router</span>
            <span className="flex gap-1.5">
              <Btn size="sm" onClick={() => void doCopy(config, 'config.json')}><Copy className="size-3.5" aria-hidden /> Sao chép</Btn>
              <Btn size="sm" onClick={download}><Download className="size-3.5" aria-hidden /> Tải về</Btn>
            </span>
          </p>
          <pre className="num max-h-48 overflow-auto rounded border border-line bg-panel-2 p-3 text-xs">{config}</pre>
        </div>
        <ol className="list-decimal space-y-1 pl-5 text-sm text-ink-2">
          <li>Chép <span className="num">collector.py</span> và <span className="num">config.json</span> lên router (OpenWrt: <span className="num">opkg install python3</span>), hoặc lên máy Linux/Raspberry Pi bất kỳ cùng mạng với DTI.</li>
          <li>Đặt địa chỉ DTI và bản đồ thanh ghi trong <strong>Sửa router</strong>; collector tự lấy cấu hình từ máy chủ.</li>
          <li>Chạy thử: <span className="num">python3 collector.py --config config.json --once</span>, rồi bấm <strong>Chọn kết nối</strong> khi router đã trực tuyến.</li>
        </ol>
        <Btn variant="primary" onClick={onClose} className="w-full">Tôi đã lưu khóa</Btn>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Thêm / sửa router
// ---------------------------------------------------------------------------
interface FormState {
  name: string; vendor: string; model: string; serialNo: string; vpnIp: string; notes: string;
  boilerId: string; enabled: boolean;
  host: string; port: string; unitId: string; fn: '3' | '4'; interval: string; regsText: string;
}

function RouterForm({ router, all, onClose, onSaved }: { router: RouterItem | null; all: RouterItem[]; onClose: () => void; onSaved: (key?: { name: string; apiKey: string }) => void }) {
  const { boilers } = useData();
  const toast = useToast();
  const editing = !!router;
  const [f, setF] = useState<FormState>({
    name: router?.name ?? '', vendor: router?.vendor ?? 'GL.iNet', model: router?.model ?? '', serialNo: router?.serialNo ?? '',
    vpnIp: router?.vpnIp ?? '', notes: router?.notes ?? '', boilerId: router?.boilerId ?? boilers[0]?.id ?? '', enabled: router?.enabled ?? true,
    host: router?.modbus.host ?? '', port: String(router?.modbus.port ?? 502), unitId: String(router?.modbus.unitId ?? 1),
    fn: (router?.modbus.function === 4 ? '4' : '3'), interval: String(router?.pollIntervalSec ?? 20),
    regsText: router?.registers ? JSON.stringify(router.registers, null, 2) : '',
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((s) => ({ ...s, [k]: v }));
  const donors = all.filter((r) => r.id !== router?.id && r.registers);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);

    let registers: unknown | null | undefined;
    if (f.regsText.trim()) {
      try {
        registers = JSON.parse(f.regsText);
      } catch {
        setErr('Bản đồ thanh ghi không phải JSON hợp lệ.');
        return;
      }
    } else if (router?.hasCustomRegisters) {
      registers = null; // xóa bản đồ riêng
    }
    const port = Number(f.port), unitId = Number(f.unitId), interval = Number(f.interval);
    const wantsModbus = f.host.trim() !== '' || (editing && router!.modbus.host !== '');
    if (wantsModbus && (!Number.isInteger(port) || port < 1 || port > 65535)) return setErr('Cổng Modbus phải từ 1 đến 65535.');
    if (wantsModbus && (!Number.isInteger(unitId) || unitId < 0 || unitId > 247)) return setErr('Unit ID Modbus phải từ 0 đến 247.');
    if (!Number.isInteger(interval) || interval < 5 || interval > 300) return setErr('Chu kỳ đọc phải từ 5 đến 300 giây.');

    const details = {
      name: f.name, vendor: f.vendor, model: f.model, serialNo: f.serialNo, vpnIp: f.vpnIp, notes: f.notes,
      pollIntervalSec: interval,
      ...(wantsModbus ? { modbus: { host: f.host.trim(), port, unitId, function: Number(f.fn) as 3 | 4 } } : {}),
      ...(registers !== undefined ? { registers } : {}),
    };

    setBusy(true);
    try {
      if (editing) {
        await api(`/api/routers/${router!.id}`, { method: 'PATCH', body: { ...details, enabled: f.enabled, boilerId: f.boilerId || null } });
        toast('Đã lưu router.');
        onSaved();
      } else {
        const created = await api<{ id: string; apiKey: string }>('/api/routers', {
          method: 'POST',
          body: { name: f.name, vendor: f.vendor, model: f.model, serialNo: f.serialNo, vpnIp: f.vpnIp, notes: f.notes, boilerId: f.boilerId || null },
        });
        try {
          if (wantsModbus || registers !== undefined) await api(`/api/routers/${created.id}`, { method: 'PATCH', body: details });
        } catch (e2) {
          toast(`Đã thêm router nhưng chưa lưu được cấu hình DTI: ${errMsg(e2)}. Mở Sửa router để thử lại.`, 'warn');
        }
        onSaved({ name: f.name, apiKey: created.apiKey });
      }
    } catch (e2) {
      setErr(errMsg(e2));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={editing ? `Sửa router ${router!.name}` : 'Thêm router'} wide>
      <form onSubmit={submit} className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Tên router"><Input required minLength={2} maxLength={80} value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="Ví dụ: Router dự phòng LH-01" /></Field>
          <Field label="Lò hơi sử dụng" hint="Lò chưa có router đang kết nối sẽ tự chọn router này.">
            <Select value={f.boilerId} onChange={(e) => set('boilerId', e.target.value)}>
              <option value="">Chưa gán</option>
              {boilers.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
            </Select>
          </Field>
          <Field label="Hãng">
            <Input list="router-vendors" value={f.vendor} onChange={(e) => set('vendor', e.target.value)} maxLength={60} />
            <datalist id="router-vendors">{VENDORS.map((v) => <option key={v} value={v} />)}</datalist>
          </Field>
          <Field label="Model"><Input value={f.model} onChange={(e) => set('model', e.target.value)} maxLength={80} placeholder="GL-X3000, RUT501, Raspberry Pi 4B…" /></Field>
          <Field label="Số seri"><Input value={f.serialNo} onChange={(e) => set('serialNo', e.target.value)} maxLength={60} /></Field>
          <Field label="IP VPN"><Input value={f.vpnIp} onChange={(e) => set('vpnIp', e.target.value)} maxLength={45} placeholder="10.8.0.2" /></Field>
          <Field label="Ghi chú" className="sm:col-span-2"><Input value={f.notes} onChange={(e) => set('notes', e.target.value)} maxLength={240} /></Field>
          {editing && (
            <div className="flex items-center gap-3 sm:col-span-2">
              <Switch checked={f.enabled} onChange={(v) => set('enabled', v)} label="Cho phép router kết nối" />
              <span className="text-sm text-ink-2">{f.enabled ? 'Router được phép gửi dữ liệu' : 'Router bị chặn: không gửi được dữ liệu và không thể chọn kết nối'}</span>
            </div>
          )}
        </div>

        <fieldset className="border-t border-line-2 pt-4">
          <legend className="mb-2 text-sm font-semibold">Cấu hình đọc DTI</legend>
          <p className="mb-3 text-sm text-ink-2">Router tự lấy các thông số này từ máy chủ nên không phải sửa file trên thiết bị. Để trống địa chỉ nếu đã khai báo trong config.json của router.</p>
          <div className="grid gap-3 sm:grid-cols-5">
            <Field label="Địa chỉ DTI" className="sm:col-span-2"><Input value={f.host} onChange={(e) => set('host', e.target.value)} placeholder="192.168.8.50" maxLength={120} /></Field>
            <Field label="Cổng"><Input type="number" min={1} max={65535} value={f.port} onChange={(e) => set('port', e.target.value)} className="num" /></Field>
            <Field label="Unit ID"><Input type="number" min={0} max={247} value={f.unitId} onChange={(e) => set('unitId', e.target.value)} className="num" /></Field>
            <Field label="Chu kỳ (giây)"><Input type="number" min={5} max={300} value={f.interval} onChange={(e) => set('interval', e.target.value)} className="num" /></Field>
            <Field label="Function code" className="sm:col-span-2">
              <Select value={f.fn} onChange={(e) => set('fn', e.target.value as '3' | '4')}>
                <option value="3">3 · Holding registers</option>
                <option value="4">4 · Input registers</option>
              </Select>
            </Field>
          </div>

          <div className="mt-4">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="regs" className="text-xs font-medium text-ink-2">Bản đồ thanh ghi Modbus (JSON)</label>
              <span className="flex flex-wrap gap-1.5">
                {donors.length > 0 && (
                  <Select aria-label="Sao chép bản đồ từ router khác" value="" onChange={(e) => { const d = donors.find((x) => x.id === e.target.value); if (d) set('regsText', JSON.stringify(d.registers, null, 2)); }} className="h-8 w-52 text-xs">
                    <option value="">Sao chép từ router khác…</option>
                    {donors.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </Select>
                )}
                <Btn size="sm" onClick={() => set('regsText', JSON.stringify(REGISTER_TEMPLATE, null, 2))}>Chèn khung mẫu</Btn>
              </span>
            </div>
            <textarea id="regs" value={f.regsText} onChange={(e) => set('regsText', e.target.value)} rows={8} spellCheck={false}
              className="num w-full rounded border border-line bg-panel p-2.5 text-xs text-ink focus:border-flame focus:outline-none" placeholder='[{ "key": "o2Pct", "address": 100, "type": "u16", "scale": 0.01 }, …]' />
            <p className="mt-1 text-xs text-ink-3">Cần đủ 9 kênh bắt buộc (o2Pct, coPpm, noxPpm, so2Ppm, flueTempC, efficiencyPct, loadPct, fuelServoPct, airServoPct); errorCode và lockout là tùy chọn. <strong className="font-medium text-warn">Địa chỉ trong khung mẫu chỉ là ví dụ</strong>: phải thay bằng giá trị trong tài liệu Modbus của Autoflame, vì đọc nhầm thanh ghi sẽ cho số liệu trông hợp lý nhưng sai.</p>
          </div>
        </fieldset>

        {err && <Notice tone="crit">{err}</Notice>}
        <div className="flex justify-end gap-2">
          <Btn onClick={onClose}>Hủy</Btn>
          <Btn type="submit" variant="primary" disabled={busy}>{busy ? 'Đang lưu…' : editing ? 'Lưu thay đổi' : 'Thêm router'}</Btn>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
export function RoutersPanel() {
  const { isAdmin, canOperate, user } = useAuth();
  const { boilers, serverNow, reload: reloadOverview } = useData();
  const toast = useToast();
  const poll = usePoll<{ routers: RouterItem[] }>((signal) => api('/api/routers', { signal }), 15000, [user?.id]);
  const [form, setForm] = useState<{ router: RouterItem | null } | null>(null);
  const [keyInfo, setKeyInfo] = useState<{ name: string; apiKey: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const routers = poll.data?.routers ?? [];
  const groups = useMemo(() => {
    const m = new Map<string, RouterItem[]>();
    for (const r of routers) {
      const k = r.boilerId ?? '';
      m.set(k, [...(m.get(k) ?? []), r]);
    }
    return [...m.entries()].sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : a[0].localeCompare(b[0])));
  }, [routers]);

  const refresh = () => { poll.reload(); reloadOverview(); };

  const activate = async (r: RouterItem) => {
    const cur = routers.find((x) => x.boilerId === r.boilerId && x.isActive);
    const warn = r.status !== 'ONLINE' ? `\n\nLƯU Ý: router này đang ${r.status === 'OFFLINE' ? 'mất liên lạc' : 'chưa từng liên lạc'}. Lò sẽ báo mất kết nối cho tới khi router gửi dữ liệu.` : '';
    if (!window.confirm(`Chuyển kết nối lò ${r.boilerCode} sang "${r.name}"?${cur ? ` Router "${cur.name}" sẽ chuyển sang dự phòng và ngừng ghi dữ liệu.` : ''}${warn}`)) return;
    setBusyId(r.id);
    try {
      await api(`/api/routers/${r.id}/activate`, { method: 'POST' });
      toast(`Lò ${r.boilerCode} đang kết nối qua ${r.name}.`);
      refresh();
    } catch (e) {
      toast(errMsg(e), 'crit');
    } finally {
      setBusyId(null);
    }
  };

  const rotate = async (r: RouterItem) => {
    if (!window.confirm(`Cấp lại khóa cho "${r.name}"? Khóa cũ mất hiệu lực ngay và router phải được cập nhật khóa mới.`)) return;
    setBusyId(r.id);
    try {
      const res = await api<{ apiKey: string }>(`/api/routers/${r.id}/rotate-key`, { method: 'POST' });
      setKeyInfo({ name: r.name, apiKey: res.apiKey });
      refresh();
    } catch (e) {
      toast(errMsg(e), 'crit');
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (r: RouterItem) => {
    if (!window.confirm(`Xóa router "${r.name}"? ${r.isActive ? 'Đây là router đang kết nối của lò: lò sẽ mất kết nối cho tới khi chọn router khác. ' : ''}Khóa API của router sẽ vô hiệu.`)) return;
    setBusyId(r.id);
    try {
      await api(`/api/routers/${r.id}`, { method: 'DELETE' });
      toast('Đã xóa router.');
      refresh();
    } catch (e) {
      toast(errMsg(e), 'crit');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Panel
      title="Router & Collector"
      subtitle="Mỗi lò có một router đang kết nối; các router còn lại ở chế độ dự phòng và chỉ báo trạng thái"
      actions={isAdmin ? <Btn size="sm" variant="primary" onClick={() => setForm({ router: null })}><Plus className="size-3.5" aria-hidden /> Thêm router</Btn> : undefined}
      bodyClassName="p-0"
    >
      {poll.loading && !poll.data ? <Loading /> : poll.error && !poll.data ? <div className="p-4"><Notice tone="crit">{poll.error}</Notice></div> : routers.length === 0 ? (
        <Empty title="Chưa có router nào" hint={isAdmin ? 'Thêm router để cấp khóa API riêng và gán cho lò hơi.' : undefined} />
      ) : (
        groups.map(([boilerId, list]) => {
          const boiler = boilers.find((b) => b.id === boilerId);
          const active = list.find((r) => r.isActive);
          const standbyReady = list.find((r) => !r.isActive && r.enabled && r.status === 'ONLINE');
          return (
            <div key={boilerId || 'none'} className="border-b border-line-2 last:border-b-0">
              <div className="flex flex-wrap items-center gap-2 bg-panel-2 px-4 py-2">
                <h3 className="text-sm font-medium">{boiler ? <><span className="num">{boiler.code}</span> <span className="font-normal text-ink-2">{boiler.name}</span></> : 'Chưa gán lò'}</h3>
                {boiler && !active && <Pill tone="crit">Chưa có router đang kết nối</Pill>}
              </div>
              {boiler && active && active.status === 'OFFLINE' && standbyReady && (
                <div className="px-4 pt-3"><Notice tone="warn">Router đang kết nối "{active.name}" mất liên lạc nhưng "{standbyReady.name}" đang trực tuyến. {canOperate ? 'Có thể chọn kết nối sang router dự phòng.' : ''}</Notice></div>
              )}
              <div className="overflow-x-auto">
                <table className="w-full border-collapse">
                  <thead><tr>
                    <th className={thCls}>Router</th><th className={thCls}>Vai trò</th><th className={thCls}>Trạng thái</th><th className={thCls}>Tín hiệu</th>
                    <th className={thCls}>Liên lạc cuối</th><th className={thCls}>Khóa API</th><th className={cx(thCls, 'text-right')}>Thao tác</th>
                  </tr></thead>
                  <tbody>
                    {list.map((r) => {
                      const role = roleOf(r);
                      const st = STATUS[r.status];
                      const canSwitch = canOperate && !!r.boilerId && r.enabled && !r.isActive;
                      return (
                        <tr key={r.id} className={cx(!r.enabled && 'opacity-60')}>
                          <td className={tdCls}>
                            <p className="font-medium">{r.name}</p>
                            <p className="text-xs text-ink-3">{[r.vendor, r.model].filter(Boolean).join(' ') || '-'}{r.serialNo && r.serialNo !== 'CHƯA NHẬP' ? ` · ${r.serialNo}` : ''}</p>
                            {r.collectorVersion && <p className="num text-xs text-ink-3">collector {r.collectorVersion}</p>}
                          </td>
                          <td className={tdCls}><Pill tone={role.tone} dot={r.isActive && r.enabled}>{role.label}</Pill></td>
                          <td className={tdCls}><Pill tone={st.tone}>{st.label}</Pill></td>
                          <td className={tdCls}><span className="flex items-center gap-2"><SignalBars rssi={r.rssiDbm} />{r.rssiDbm !== null && <span className="num text-xs text-ink-2">{r.rssiDbm} dBm · {r.signalLabel}</span>}</span></td>
                          <td className={cx(tdCls, 'text-ink-2')} title={fmtDateTime(r.lastSeenAt)}>{r.lastSeenAt ? `${fmtAgo((serverNow - Date.parse(r.lastSeenAt)) / 1000)} trước` : '-'}</td>
                          <td className={tdCls}>{r.hasKey ? <span className="num text-xs text-ink-2">{r.keyPrefix ? `${r.keyPrefix}…` : 'Đã cấp'}</span> : <Pill tone="warn">Chưa cấp khóa riêng</Pill>}</td>
                          <td className={tdCls}>
                            <div className="flex flex-wrap justify-end gap-1.5">
                              {canSwitch && <Btn size="sm" variant="primary" disabled={busyId === r.id} onClick={() => void activate(r)}>Chọn kết nối</Btn>}
                              {isAdmin && <Btn size="sm" onClick={() => setForm({ router: r })}>Sửa</Btn>}
                              {isAdmin && <Btn size="sm" disabled={busyId === r.id} onClick={() => void rotate(r)}>{r.hasKey ? 'Cấp lại khóa' : 'Cấp khóa'}</Btn>}
                              {isAdmin && <Btn size="sm" variant="ghost" disabled={busyId === r.id} onClick={() => void remove(r)}>Xóa</Btn>}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          );
        })
      )}
      {!canOperate && routers.length > 0 && <p className="border-t border-line-2 px-4 py-3 text-xs text-ink-3">Đăng nhập với quyền Vận hành để chọn router kết nối; quyền Quản trị để thêm, sửa và cấp khóa.</p>}

      {form && (
        <RouterForm
          router={form.router}
          all={routers}
          onClose={() => setForm(null)}
          onSaved={(key) => { setForm(null); refresh(); if (key) setKeyInfo(key); }}
        />
      )}
      <KeyModal info={keyInfo} onClose={() => setKeyInfo(null)} />
    </Panel>
  );
}
