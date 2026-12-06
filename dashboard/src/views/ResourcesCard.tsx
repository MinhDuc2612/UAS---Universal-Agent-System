import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { HardwareInfo } from '../api/types';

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
        <h2>Resources</h2>
        <p className="state error">Failed to read hardware: {error}</p>
      </div>
    );
  }
  if (hw === null) {
    return (
      <div className="card">
        <h2>Resources</h2>
        <p className="state">Reading hardware…</p>
      </div>
    );
  }

  const { memory, cpu, gpus, loadedModels } = hw;
  return (
    <div className="card">
      <h2>Resources</h2>
      <div className="grid">
        <div className="stat">
          <div className="label">{memory.kind === 'unified' ? 'Unified memory' : 'RAM'}</div>
          <div className="value">{gb(memory.totalBytes)}</div>
          <div className="label">{gb(memory.freeBytes)} free</div>
        </div>
        {memory.kind === 'unified' && (
          <div className="stat">
            <div className="label">GPU may use</div>
            <div className="value">
              {memory.gpuLimitBytes !== undefined ? gb(memory.gpuLimitBytes) : 'macOS default'}
            </div>
            <div className="label">sysctl iogpu.wired_limit_mb</div>
          </div>
        )}
        <div className="stat">
          <div className="label">CPU</div>
          <div className="value">{cpu.cores} cores</div>
          <div className="label">
            {cpu.model} · load {cpu.load1.toFixed(1)}
            {cpu.temperatureC !== undefined ? ` · ${cpu.temperatureC.toFixed(0)} °C` : ''}
          </div>
        </div>
      </div>

      <div className="label">GPUs</div>
      {gpus.length === 0 ? (
        <p className="state">No GPU detected (no nvidia-smi, rocm-smi or mthreads-gmi answered).</p>
      ) : (
        <ul className="mono">
          {gpus.map((g) => (
            <li key={`${g.vendor}-${g.index}`}>
              {g.name}
              {g.vendor === 'apple'
                ? ' · shares unified memory'
                : [
                    g.totalBytes !== undefined
                      ? ` · VRAM ${g.usedBytes !== undefined ? gb(g.usedBytes) : '?'} / ${gb(g.totalBytes)}`
                      : ' · VRAM not detected',
                    g.utilizationPct !== undefined ? ` · ${g.utilizationPct}% busy` : '',
                    g.temperatureC !== undefined ? ` · ${g.temperatureC.toFixed(0)} °C` : '',
                  ].join('')}
            </li>
          ))}
        </ul>
      )}

      <div className="label">Loaded models (Ollama)</div>
      {loadedModels === undefined ? (
        <p className="state">Ollama is not running on this machine.</p>
      ) : loadedModels.length === 0 ? (
        <p className="state">No model loaded.</p>
      ) : (
        <ul className="mono">
          {loadedModels.map((m) => (
            <li key={m.name}>
              {m.name} · {gb(m.sizeBytes)}
              {m.sizeBytes > m.vramBytes && memory.kind === 'discrete' && (
                <span className="warn"> · {gb(m.sizeBytes - m.vramBytes)} runs from RAM (slower)</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
