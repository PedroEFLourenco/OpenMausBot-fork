import type { FixerChoice, ForkFixer } from "../../electron/fork-fixers.mjs";
import { effortLabel } from "@/components/ModelPicker";
import { SettingRow } from "@/components/SettingsPrimitives";
import { Select } from "@/components/Select";
import { isEffortLevel } from "../../shared/wire";

export interface FixerPick {
  instanceId: string;
  model: string | null;
  effort: string | null;
}

const SELECT = "w-full max-w-[240px]";

/** The app's own words for an effort level; OpenCode's variants are its own names. */
const effortName = (effort: string) => (isEffortLevel(effort) ? effortLabel(effort) : effort.charAt(0).toUpperCase() + effort.slice(1));

/** The AI, model and effort that fix an update's conflicts; null chooses Claude Code on this Mac's PATH. */
export function FixerRows({ fixer, choices, fallback, takesOver, choose }: {
  fixer: ForkFixer | null; choices: FixerChoice[]; fallback: string; takesOver: string[]; choose: (pick: FixerPick | null) => void;
}) {
  const choice = fixer && choices.find((each) => each.instanceId === fixer.instanceId);
  const model = choice && fixer.model ? choice.models.find((each) => each.id === fixer.model) : undefined;
  const efforts = choice ? (model ? model.efforts : choice.efforts) : [];
  const gone = fixer && !choice;
  const modelGone = Boolean(choice && fixer.model && !model);
  const effortGone = Boolean(choice && fixer.effort && !efforts.includes(fixer.effort));

  return <>
    <SettingRow title="AI for conflicts"
      subtitle={[
        choice?.reason ?? (gone ? `${fixer.name} is no longer set up in this app. Choose another AI.` : "Any AI set up in Settings → AI whose program runs on this Mac. It uses that program's own sign-in."),
        !gone && !choice?.reason && takesOver.length > 0 && `If its usage runs out, the next one takes over: ${takesOver.join(", ")}.`,
      ].filter(Boolean).join(" ")}>
      <Select size="sm" className={SELECT} aria-label="AI for conflicts" value={fixer?.instanceId ?? ""}
        onChange={(event) => choose(event.target.value ? { instanceId: event.target.value, model: null, effort: null } : null)}>
        <option value="">{fallback === "Claude Code" ? "Claude Code on this Mac" : fallback}</option>
        {gone && <option value={fixer.instanceId ?? ""} disabled>{fixer.name}</option>}
        {choices.map((each) => <option key={each.instanceId} value={each.instanceId} disabled={Boolean(each.reason)}>
          {each.reason ? `${each.name} (cannot fix conflicts)` : each.name}
        </option>)}
      </Select>
    </SettingRow>
    {choice && (choice.models.length > 0 || modelGone) && <SettingRow title="Model"
      subtitle={modelGone ? `${choice.name} no longer offers ${fixer.model}. Choose another model.` : "The default is the one the program picks itself."}>
      <Select size="sm" className={SELECT} aria-label="Model for conflicts" value={fixer.model ?? ""}
        onChange={(event) => {
          const next = choice.models.find((each) => each.id === event.target.value);
          choose({ instanceId: choice.instanceId, model: next?.id ?? null, effort: fixer.effort && (next?.efforts ?? choice.efforts).includes(fixer.effort) ? fixer.effort : null });
        }}>
        <option value="">Default model</option>
        {modelGone && <option value={fixer.model!} disabled>{fixer.model}</option>}
        {choice.models.map((each) => <option key={each.id} value={each.id}>{each.label}</option>)}
      </Select>
    </SettingRow>}
    {choice && !modelGone && (efforts.length > 0 || effortGone) && <SettingRow title="Effort"
      subtitle={effortGone ? `This model no longer offers ${effortName(fixer.effort!)} effort. Choose another.` : "More effort fixes harder conflicts, and takes longer and costs more."}>
      <Select size="sm" className={SELECT} aria-label="Effort for conflicts" value={fixer.effort ?? ""}
        onChange={(event) => choose({ instanceId: choice.instanceId, model: fixer.model, effort: event.target.value || null })}>
        <option value="">Default effort</option>
        {effortGone && <option value={fixer.effort!} disabled>{effortName(fixer.effort!)}</option>}
        {efforts.map((each) => <option key={each} value={each}>{effortName(each)}</option>)}
      </Select>
    </SettingRow>}
  </>;
}
