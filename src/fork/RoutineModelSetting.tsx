// A bot's routine model, beside its own (deep) one in the bot's Model settings (server/fork-handoffs.ts). The Chief sends
// edits, format changes, re-renders and small follow-ups as routine work, and ask_document reads on it too.
import { useEffect, useState } from "react";
import { offeredEffortLevels } from "../../shared/wire";
import { effortLabel } from "@/components/ModelPicker";
import { Select } from "@/components/Select";
import { api } from "@/state/api";
import type { Bot, InstanceInfo } from "@/state/store";
import { sameFields, useStoreSelector } from "@/state/store-select";

interface Routine { model: string; effort?: string }

const usableModels = (instance: InstanceInfo | undefined) =>
  instance?.models.options.filter((model) => !model.orgBlocked && !model.needsCliUpdate && (instance.snapshot.authenticated !== false || model.custom)) ?? [];

export function RoutineModelSetting({ bot }: { bot: Bot }) {
  const state = useStoreSelector((s) => ({ instances: s.instances }), sameFields);
  const [routine, setRoutine] = useState<Routine | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const instance = state.instances.find((candidate) => candidate.instanceId === bot.modelSelection.instanceId);
  const models = usableModels(instance);

  useEffect(() => {
    let live = true;
    api<{ routines: Record<string, Routine> }>("/api/fork/routines")
      .then((answer) => { if (live) setRoutine(answer.routines[bot.id] ?? null); })
      .catch(() => { if (live) setRoutine(undefined); });
    return () => { live = false; };
  }, [bot.id]);

  if (routine === undefined || !instance) return null;
  const modelChoice = models.length > 1;
  const chosenModel = routine?.model ?? (modelChoice ? "" : bot.modelSelection.model);
  const levels = offeredEffortLevels(instance, chosenModel || bot.modelSelection.model) ?? [];
  const save = async (next: Routine | null) => {
    try {
      const answer = await api<{ routines: Record<string, Routine> }>(`/api/fork/bots/${bot.id}/routine`, { method: "PUT", body: JSON.stringify(next ?? { model: null }) });
      setRoutine(answer.routines[bot.id] ?? null);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    <div className="rounded-xl bg-card p-4" data-fork-routine-model="">
      <div className="text-[15px] font-medium text-ink">Routine work</div>
      <div className="mt-0.5 text-[13px] text-ink-secondary">
        When the Chief hands this bot an edit, a format change, a re-render or a small follow-up, it runs here. New design and hard
        reasoning run on the model above. ask_document reads long documents here too.
      </div>
      {!modelChoice && !levels.length ? (
        <div className="mt-3 text-[13px] text-ink-secondary">This engine offers one model and no effort levels, so routine work runs like deep work.</div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {modelChoice && (
            <Select size="sm" aria-label="Routine model" value={chosenModel}
              onChange={(event) => void save(event.target.value ? { model: event.target.value } : null)}>
              <option value="">Same as above (no routine model)</option>
              {models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
            </Select>
          )}
          {levels.length > 0 && (chosenModel || !modelChoice) && (
            <Select size="sm" aria-label="Routine effort" value={routine?.effort ?? ""}
              onChange={(event) => void save({ model: chosenModel || bot.modelSelection.model, ...(event.target.value ? { effort: event.target.value } : {}) })}>
              <option value="">Default effort</option>
              {levels.map((level) => <option key={level} value={level}>{effortLabel(level)}</option>)}
            </Select>
          )}
          {!modelChoice && routine && (
            <button type="button" className="ui-button" onClick={() => void save(null)}>Same as above</button>
          )}
        </div>
      )}
      {error && <div className="mt-2 text-[12px] text-ink-secondary">{error}</div>}
    </div>
  );
}
