import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { HardwareInfo } from '../api/types';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

const num = (bytes: number): string => (bytes / 2 ** 30).toFixed(1);
const gb = (bytes: number): string => `${num(bytes)} GB`;
const pct = (share: number): string => `${Math.round(share * 100)}%`;
/** From this share on, the bar is `--warn` (v3: "high"). */
export const HIGH = 0.8;

/** One cell of the strip; no `share` = nothing real to measure, so no bar and `—`. */
export interface Resource {
  k: string;
  v: string;
  share?: number;
  sub: string;
}

/** The strip's cells from what the server detected: CPU, RAM, then each GPU. Never guessed. */
export function resources(hw: HardwareInfo, t: ReturnType<typeof useT>): Resource[] {
  const { memory, cpu, gpus, loadedModels } = hw;
  const temp = (c: number | undefined): string => (c !== undefined ? ` · ${c.toFixed(0)} °C` : '');
  const used = memory.totalBytes - memory.freeBytes;
  // A model bigger than its VRAM runs partly from RAM (discrete memory only).
  const spill =
    memory.kind === 'discrete'
      ? (loadedModels ?? []).reduce((sum, m) => sum + Math.max(0, m.sizeBytes - m.vramBytes), 0)
      : 0;
  const out: Resource[] = [
    {
      k: t('resourcesCard.cpu'),
      v: `${cpu.load1.toFixed(1)} / ${cpu.cores}`,
      share: Math.min(1, cpu.load1 / cpu.cores),
      sub: `${cpu.model} · ${t('resourcesCard.cores', { count: cpu.cores })}${temp(cpu.temperatureC)}`,
    },
    {
      k: t('resourcesCard.ram'),
      v: `${num(used)} / ${gb(memory.totalBytes)}`,
      share: used / memory.totalBytes,
      sub:
        memory.kind === 'unified'
          ? `${t('resourcesCard.unified')} · ${t('resourcesCard.gpuMayUse')} ${
              memory.gpuLimitBytes !== undefined ? gb(memory.gpuLimitBytes) : t('resourcesCard.macosDefault')
            }`
          : [
              t('resourcesCard.free', { size: gb(memory.freeBytes) }),
              ...(spill > 0 ? [t('resourcesCard.runsFromRam', { size: gb(spill) })] : []),
            ].join(' · '),
    },
  ];
  if (gpus.length === 0) out.push({ k: t('resourcesCard.gpu'), v: '—', sub: t('resourcesCard.noGpu') });
  for (const g of gpus) {
    if (g.vendor === 'apple') {
      out.push({ k: t('resourcesCard.gpu'), v: '—', sub: `${g.name} · ${t('resourcesCard.sharesUnified')}` });
      continue;
    }
    const busy = g.utilizationPct !== undefined ? ` · ${t('resourcesCard.busy', { pct: g.utilizationPct })}` : '';
    out.push(
      g.totalBytes !== undefined && g.usedBytes !== undefined
        ? {
            k: t('resourcesCard.gpu'),
            v: `${num(g.usedBytes)} / ${gb(g.totalBytes)}`,
            share: g.usedBytes / g.totalBytes,
            sub: `VRAM · ${g.name}${busy}${temp(g.temperatureC)}`,
          }
        : {
            k: t('resourcesCard.gpu'),
            v: '—',
            sub: `${g.name} · ${t('resourcesCard.vramNotDetected')}${busy}${temp(g.temperatureC)}`,
          }
    );
  }
  return out;
}

/**
 * Resources strip (memory.md log #41; v3 layout CC-021): CPU load, RAM and
 * each GPU's VRAM as a bar, the values, and a line with the details (unified
 * vs discrete memory, a model that spills to RAM). Read again on reconnect.
 */
export function ResourcesCard({ live = true }: { live?: boolean }) {
  const [hw, setHw] = useState<HardwareInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const t = useT();

  useEffect(() => {
    if (!live) return;
    let alive = true;
    api
      .hardware()
      .then((h) => {
        if (alive) {
          setHw(h);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (alive) setError(errText(e));
      });
    return () => {
      alive = false;
    };
  }, [live]);

  return (
    <section className="sec res">
      <h2 className="res-label">{t('resourcesCard.title')}</h2>
      {error !== null ? (
        <p className="res-note error">{t('resourcesCard.failed', { error })}</p>
      ) : hw === null ? (
        <p className="res-note">{t('resourcesCard.loading')}</p>
      ) : (
        resources(hw, t).map((r, i) => (
          <div key={i} className="res-cell">
            <span className="ink2">{r.k}</span>
            <div className={r.share !== undefined && r.share >= HIGH ? 'bar high' : 'bar'} aria-hidden="true">
              {r.share !== undefined && <div style={{ width: pct(r.share) }} />}
            </div>
            <span className="v">
              <bdi dir="ltr">{r.v}</bdi>
            </span>
            <span className="pct">
              <bdi dir="ltr">{r.share !== undefined ? pct(r.share) : '—'}</bdi>
            </span>
            <span className="sub" title={r.sub} dir="auto">
              {r.sub}
            </span>
          </div>
        ))
      )}
    </section>
  );
}
