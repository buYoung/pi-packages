import { digest } from "../canonical-json.js";
import { canonicalPowerShellCommand } from "../shell/powershell-commands.js";
import {
    evaluateRules,
    matchesRule,
    type PrefixRule,
    powershellRuleGroups,
    type RuleGroup,
    type RuleMatch,
    type RuleSource,
    ruleCommands,
} from "./rules.js";

type CommandRuleMatch = PrefixRule | RuleMatch;

/** Rule matches for one shell command, one entry per command group. */
export interface CommandRuleEvaluation {
    readonly matches: readonly (readonly CommandRuleMatch[])[];
    readonly forbidden?: CommandRuleMatch;
    readonly prompted?: CommandRuleMatch;
    /** Every command group has an allow and no rule prompts. */
    readonly isAllowed: boolean;
}

/**
 * Settings prefix rules plus trusted rule files, with a bounded cache of the rule-file
 * matches for each command.
 */
export class CommandRules {
    private readonly matchCache = new Map<
        string,
        readonly (readonly RuleMatch[])[]
    >();
    constructor(
        readonly rules: readonly PrefixRule[],
        readonly sources: readonly RuleSource[] = [],
    ) {}
    async evaluate(
        tool: string,
        command: string,
        shellPath: string,
        signal?: AbortSignal,
    ): Promise<CommandRuleEvaluation> {
        const ruleGroups: readonly RuleGroup[] =
            tool === "powershell"
                ? powershellRuleGroups(command, shellPath)
                : ruleCommands(command, shellPath).map((argv) => ({
                      argv,
                      isPowerShellCommand: false,
                  }));
        // Commands lowered from PowerShell also match the documented name of an alias or
        // differently cased cmdlet; a group's matches are the union of both forms.
        // Bash-family scripts unwrapped from PowerShell keep their own command names.
        const ruleForms = ruleGroups.map(({ argv, isPowerShellCommand }) => {
            const canonical = isPowerShellCommand
                ? canonicalPowerShellCommand(argv[0] ?? "")
                : undefined;
            return canonical === undefined || canonical === argv[0]
                ? [argv]
                : [argv, [canonical, ...argv.slice(1)]];
        });
        const ruleInputs = ruleForms.flat();
        const key = digest(ruleInputs);
        let compiledMatches = this.matchCache.get(key);
        if (!compiledMatches && this.sources.length) {
            compiledMatches = (
                await evaluateRules(this.sources, ruleInputs, signal)
            ).matches;
            if (this.matchCache.size >= 256) {
                const oldestKey = this.matchCache.keys().next().value;
                if (oldestKey !== undefined) this.matchCache.delete(oldestKey);
            }
            this.matchCache.set(key, compiledMatches);
        }
        let formIndex = 0;
        const matches = ruleForms.map((forms) =>
            forms.flatMap((argv) => {
                const index = formIndex++;
                return [
                    ...this.rules.filter((rule) => matchesRule(argv, rule)),
                    ...(compiledMatches?.[index] ?? []),
                ];
            }),
        );
        const forbidden = matches
            .flat()
            .find((rule) => rule.decision === "forbidden");
        const prompted = matches
            .flat()
            .find((rule) => rule.decision === "prompt");
        return {
            matches,
            forbidden,
            prompted,
            isAllowed:
                !prompted &&
                matches.length > 0 &&
                matches.every((group) =>
                    group.some((rule) => rule.decision === "allow"),
                ),
        };
    }
}
