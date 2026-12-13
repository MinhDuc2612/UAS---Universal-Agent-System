import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { HardwareInfo } from '../api/types';
import { useT } from '../i18n';

const gb = (bytes: number): string => `${(bytes / 2 ** 30).toFixed(1)} GB`;

/**
 * Resources card (memory.md log #41). Shows what the server detected on this
 * machine: unified vs discrete memory, each GPU, the CPU, and which Ollama
 * models spill out of VRAM. A value the server could not read is shown as
 * "not detected", never guessed.
 */
export function ResourcesCard() {
  const [hw, setHw] = useState<HardwareInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const t = useT();

  useEffect(() => {
    let alive = true;
    api
      .hardware()
      .then((h) => {
        if (alive) setHw(h);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, []);

  if (error !== null) {
    return (
      <div className="card">
        <h2>{t('resourcesCard.title')}</h2>
        <p className="state error">{t('resourcesCard.failed', { error })}</p>
      </div>
    );
  }
  if (hw === null) {
    return (
      <div className="card">
        <h2>{t('resourcesCard.title')}</h2>
        <p className="state">{t('resourcesCard.loading')}</p>
      </div>
    );
  }

  const { memory, cpu, gpus, loadedModels } = hw;
  return (
    <div className="card">
      <h2>{t('resourcesCard.title')}</h2>
      <div className="grid">
        <div className="stat">
          <div className="label">{memory.kind === 'unified' ? t('resourcesCard.unified') : t('resourcesCard.ram')}</div>
          <div className="value">{gb(memory.totalBytes)}</div>
          <div className="label">{t('resourcesCard.free', { size: gb(memory.freeBytes) })}</div>
        </div>
        {memory.kind === 'unified' && (
          <div className="stat">
            <div className="label">{t('resourcesCard.gpuMayUse')}</div>
            <div className="value">
              {memory.gpuLimitBytes !== undefined ? gb(memory.gpuLimitBytes) : t('resourcesCard.macosDefault')}
            </div>
            <div className="label">sysctl iogpu.wired_limit_mb</div>
          </div>
        )}
        <div className="stat">
          <div className="label">{t('resourcesCard.cpu')}</div>
          <div className="value">{t('resourcesCard.cores', { count: cpu.cores })}</div>
          <div className="label">
            {cpu.model} · {t('resourcesCard.load', { load: cpu.load1.toFixed(1) })}
            {cpu.temperatureC !== undefined ? ` · ${cpu.temperatureC.toFixed(0)} °C` : ''}
          </div>
        </div>
      </div>

      <div className="label">{t('resourcesCard.gpus')}</div>
      {gpus.length === 0 ? (
        <p className="state">{t('resourcesCard.noGpu')}</p>
      ) : (
        <ul className="mono">
          {gpus.map((g) => (
            <li key={`${g.vendor}-${g.index}`}>
              {g.name}
              {g.vendor === 'apple'
                ? ` · ${t('resourcesCard.sharesUnified')}`
                : [
                    g.totalBytes !== undefined
                      ? ` · ${t('resourcesCard.vram', { used: g.usedBytes !== undefined ? gb(g.usedBytes) : '?', total: gb(g.totalBytes) })}`
                      : ` · ${t('resourcesCard.vramNotDetected')}`,
                    g.utilizationPct !== undefined ? ` · ${t('resourcesCard.busy', { pct: g.utilizationPct })}` : '',
                    g.temperatureC !== undefined ? ` · ${g.temperatureC.toFixed(0)} °C` : '',
                  ].join('')}
            </li>
          ))}
        </ul>
      )}

      <div className="label">{t('resourcesCard.loadedModels')}</div>
      {loadedModels === undefined ? (
        <p className="state">{t('resourcesCard.ollamaNotRunning')}</p>
      ) : loadedModels.length === 0 ? (
        <p className="state">{t('resourcesCard.noModelLoaded')}</p>
      ) : (
        <ul className="mono">
          {loadedModels.map((m) => (
            <li key={m.name}>
              {m.name} · {gb(m.sizeBytes)}
              {m.sizeBytes > m.vramBytes && memory.kind === 'discrete' && (
                <span className="warn">
                  {' '}
                  · {t('resourcesCard.runsFromRam', { size: gb(m.sizeBytes - m.vramBytes) })}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
