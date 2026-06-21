/**
 * Guided Apply Extension
 *
 * Human-in-the-loop apply mode for Pi. When enabled, `edit` and `write`
 * tool calls are intercepted before execution: the proposed change is shown
 * in a review UI, then the human chooses Apply manually, Auto-apply, Reject,
 * or Cancel.
 *
 * Features:
 * - `/guided-apply` command (or `/guided-apply on|off`) to toggle
 * - `/guided` alias
 * - `--guided-apply` flag to start in guided apply mode
 * - Footer status indicator
 * - System-prompt hint so the agent frames edits as proposals
 * - Scrollable syntax-highlighted review screen (↑/↓, PgUp/PgDn, Home/End)
 * - y/Enter = applied, n = declined, Esc = cancel
 * - State persisted across session resume
 *
 * Usage:
 *   pi                  # then /guided-apply
 *   pi --guided-apply
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { getLanguageFromPath, highlightCode, renderDiff } from '@earendil-works/pi-coding-agent'
import { Key, matchesKey, truncateToWidth } from '@earendil-works/pi-tui'
import * as Diff from 'diff'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
const STATE_KEY = 'guided-apply'
const CONTEXT_MESSAGE = `[GUIDED APPLY ACTIVE]
You are in Guided Apply mode. Your edit and write tool calls will be shown to the user for review. The user chooses Apply manually, Auto-apply, Reject, or Cancel.

Behavior:
- Call edit/write exactly as you normally would to propose a change.
- The review UI offers: Apply manually, Auto-apply, Reject, Cancel.
- On manual apply, the tool result includes the current file content or actual diff after the user's edits.
- On auto-apply, Pi runs the normal edit/write tool directly.
- On reject/cancel, do not assume the file changed; ask what to adjust or propose a revised edit.
- You may still use read, bash, grep, find, ls freely.`
const MAX_FULL_FILE_CONTEXT_BYTES = 32 * 1024

type EditArgs = { path: string; edits: Array<{ oldText: string; newText: string }> }
type WriteArgs = { path: string; content: string }

type Verdict = 'manual' | 'autoApply' | 'rejected' | 'cancelled'

/**
 * Scrollable review component showing a proposed edit/write with syntax
 * highlighting and a yes/no prompt. Returns a verdict via `done`.
 */
class GuidedApplyReview {
    private lines: string[]
    private scroll = 0
    private headerLines: string[]
    private footerLines: string[]
    private height = 24
    private width = 80
    private dirty = true
    private cached: string[] = []

    public onDone?: (v: Verdict) => void

    constructor(
        private title: string,
        bodyLines: string[],
        private theme: ExtensionContext['ui']['theme'],
    ) {
        this.headerLines = this.buildHeader()
        this.footerLines = this.buildFooter()
        this.lines = bodyLines
    }

    private buildHeader(): string[] {
        const t = this.theme
        return [
            t.fg('accent', t.bold(this.title)),
            t.fg('dim', '─'.repeat(Math.max(0, this.width - 2))),
        ]
    }

    private buildFooter(): string[] {
        const t = this.theme
        return [
            t.fg('dim', '─'.repeat(Math.max(0, this.width - 2))),
            [
                t.fg('success', 'Enter') + t.fg('muted', '= apply manually'),
                t.fg('warning', 'a') + t.fg('muted', '= auto-apply'),
                t.fg('error', 'r') + t.fg('muted', '= reject'),
                t.fg('dim', 'Esc=cancel'),
                t.fg('dim', '↑↓ scroll'),
            ].join('  '),
        ]
    }

    handleInput(data: string): void {
        if (matchesKey(data, Key.enter)) {
            this.onDone?.('manual')
        } else if (data === 'a' || data === 'A') {
            this.onDone?.('autoApply')
        } else if (data === 'r' || data === 'R') {
            this.onDone?.('rejected')
        } else if (matchesKey(data, Key.escape)) {
            this.onDone?.('cancelled')
        } else if (matchesKey(data, Key.down) || data === 'j') {
            this.scroll = Math.min(
                this.scroll + 1,
                Math.max(0, this.lines.length - this.bodyHeight()),
            )
            this.dirty = true
        } else if (matchesKey(data, Key.up) || data === 'k') {
            this.scroll = Math.max(0, this.scroll - 1)
            this.dirty = true
        } else if (matchesKey(data, Key.pageDown)) {
            this.scroll = Math.min(
                this.scroll + this.bodyHeight(),
                Math.max(0, this.lines.length - this.bodyHeight()),
            )
            this.dirty = true
        } else if (matchesKey(data, Key.pageUp)) {
            this.scroll = Math.max(0, this.scroll - this.bodyHeight())
            this.dirty = true
        } else if (matchesKey(data, Key.end)) {
            this.scroll = Math.max(0, this.lines.length - this.bodyHeight())
            this.dirty = true
        } else if (matchesKey(data, Key.home)) {
            this.scroll = 0
            this.dirty = true
        }
    }

    private bodyHeight(): number {
        return Math.max(1, this.height - this.headerLines.length - this.footerLines.length)
    }

    render(width: number): string[] {
        if (width !== this.width) {
            this.width = width
            this.headerLines = this.buildHeader()
            this.footerLines = this.buildFooter()
            this.dirty = true
        }
        if (!this.dirty && this.cached.length) return this.cached

        const bodyH = this.bodyHeight()
        const maxScroll = Math.max(0, this.lines.length - bodyH)
        if (this.scroll > maxScroll) this.scroll = maxScroll
        const view = this.lines.slice(this.scroll, this.scroll + bodyH)

        const out: string[] = []
        for (const l of this.headerLines) out.push(truncateToWidth(l, width))
        for (const l of view) out.push(truncateToWidth(l, width))
        // pad to fill body height
        while (out.length < this.headerLines.length + bodyH) out.push('')
        for (const l of this.footerLines) out.push(truncateToWidth(l, width))

        this.cached = out
        this.dirty = false
        return out
    }

    setHeight(h: number): void {
        if (h !== this.height) {
            this.height = h
            this.dirty = true
        }
    }

    invalidate(): void {
        this.dirty = true
        this.headerLines = this.buildHeader()
        this.footerLines = this.buildFooter()
    }
}

function splitDiffLines(text: string): string[] {
    const lines = text.split('\n')
    if (lines.at(-1) === '') lines.pop()
    return lines
}

function generateDisplayDiff(oldContent: string, newContent: string): string {
    let oldLine = 1
    let newLine = 1
    const out: string[] = []

    for (const part of Diff.diffLines(oldContent, newContent)) {
        for (const line of splitDiffLines(part.value)) {
            if (part.added) {
                out.push(`+${newLine} ${line}`)
                newLine++
            } else if (part.removed) {
                out.push(`-${oldLine} ${line}`)
                oldLine++
            } else {
                out.push(` ${newLine} ${line}`)
                oldLine++
                newLine++
            }
        }
    }
    return out.join('\n')
}

/** Apply edit tool replacements in-memory so Pi's real diff renderer can preview them. */
function applyExactEdits(content: string, edits: EditArgs['edits']): string {
    const matches = edits.map((edit) => {
        const start = content.indexOf(edit.oldText)
        if (start === -1) throw new Error('oldText not found')
        const again = content.indexOf(edit.oldText, start + edit.oldText.length)
        if (again !== -1) throw new Error('oldText is not unique')
        return { start, end: start + edit.oldText.length, newText: edit.newText }
    })

    matches.sort((a, b) => a.start - b.start)
    for (let i = 1; i < matches.length; i++) {
        if (matches[i]!.start < matches[i - 1]!.end) throw new Error('edit blocks overlap')
    }

    let out = ''
    let pos = 0
    for (const m of matches) {
        out += content.slice(pos, m.start) + m.newText
        pos = m.end
    }
    return out + content.slice(pos)
}

/** Build Pi-style diff body lines for an edit tool call. */
function buildEditBody(
    args: EditArgs,
    beforeContent: string,
    theme: ExtensionContext['ui']['theme'],
): string[] {
    const proposedContent = applyExactEdits(beforeContent, args.edits)
    const diff = generateDisplayDiff(beforeContent, proposedContent)
    return renderDiff(diff)
        .split('\n')
        .map((line) => line || theme.fg('dim', ' '))
}

/** Build syntax-highlighted body lines for a write tool call. */
function buildWriteBody(args: WriteArgs, theme: ExtensionContext['ui']['theme']): string[] {
    const lang = getLanguageFromPath(args.path) ?? 'text'
    const hl = highlightCode(args.content, lang)
    const lineCount = hl.length
    return [theme.fg('dim', `${lineCount} line${lineCount === 1 ? '' : 's'}`), '', ...hl]
}

function summarize(args: EditArgs | WriteArgs): string {
    if ('edits' in args) {
        return `${args.edits.length} edit block${args.edits.length === 1 ? '' : 's'}`
    }
    return `${args.content.split('\n').length} lines`
}

function bytes(text: string): number {
    return Buffer.byteLength(text, 'utf8')
}

async function buildAppliedResult(
    kind: 'edit' | 'write',
    input: EditArgs | WriteArgs,
    cwd: string,
    beforeContent: string | undefined,
): Promise<string> {
    const filePath = resolve(cwd, input.path)
    let actualContent: string
    try {
        actualContent = await readFile(filePath, 'utf8')
    } catch (error) {
        return `User confirmed they applied the ${kind} to ${input.path} manually, but Guided Apply could not read the file afterwards: ${String(error)}. Treat the ${kind} as applied, but reread the file if needed.`
    }

    const lang = getLanguageFromPath(input.path) ?? 'text'
    if (bytes(actualContent) <= MAX_FULL_FILE_CONTEXT_BYTES) {
        return `User confirmed they applied the ${kind} to ${input.path} manually. Current full file content after the user's edits:\n\n\`\`\`${lang}\n${actualContent}\n\`\`\``
    }

    if (beforeContent !== undefined) {
        const diff = generateDisplayDiff(beforeContent, actualContent)
        return `User confirmed they applied the ${kind} to ${input.path} manually. The file is ${bytes(actualContent)} bytes, so Guided Apply is sending the actual diff from before confirmation instead of the full file:\n\n\`\`\`diff\n${diff}\n\`\`\``
    }

    return `User confirmed they applied the ${kind} to ${input.path} manually. The file is ${bytes(actualContent)} bytes, so Guided Apply did not send the full file. Reread ${input.path} if you need exact current content.`
}

export default function guidedApply(pi: ExtensionAPI): void {
    let enabled = false

    pi.registerFlag('guided-apply', {
        description: 'Start in Guided Apply mode (review edit/write proposals before applying)',
        type: 'boolean',
        default: false,
    })

    function updateStatus(ctx: ExtensionContext): void {
        if (enabled) {
            ctx.ui.setStatus('guided-apply', ctx.ui.theme.fg('warning', '✋ guided apply'))
        } else {
            ctx.ui.setStatus('guided-apply', undefined)
        }
    }

    function persist(): void {
        pi.appendEntry(STATE_KEY, { enabled })
    }

    function hasContextMessage(ctx: ExtensionContext): boolean {
        return ctx.sessionManager
            .getEntries()
            .some((e) => e.type === 'custom_message' && e.customType === 'guided-apply-context')
    }

    function appendContextMessage(ctx: ExtensionContext): void {
        if (hasContextMessage(ctx)) return
        pi.sendMessage(
            {
                customType: 'guided-apply-context',
                content: CONTEXT_MESSAGE,
                display: false,
            },
            { deliverAs: 'nextTurn' },
        )
    }

    function setMode(on: boolean, ctx: ExtensionContext): void {
        const wasEnabled = enabled
        enabled = on
        persist()
        updateStatus(ctx)
        if (enabled && !wasEnabled) appendContextMessage(ctx)
        ctx.ui.notify(
            enabled
                ? 'Guided Apply ON — edit/write proposals require review.'
                : 'Guided Apply OFF.',
            'info',
        )
    }

    function toggle(ctx: ExtensionContext): void {
        setMode(!enabled, ctx)
    }

    function handleToggleCommand(args: string, ctx: ExtensionContext): void {
        const a = (args ?? '').trim().toLowerCase()
        if (a === 'on') setMode(true, ctx)
        else if (a === 'off') setMode(false, ctx)
        else toggle(ctx)
    }

    pi.registerCommand('guided-apply', {
        description: 'Toggle Guided Apply mode (review edit/write proposals before applying)',
        handler: async (args, ctx) => handleToggleCommand(args, ctx),
    })

    pi.registerCommand('guided', {
        description: 'Alias for /guided-apply',
        handler: async (args, ctx) => handleToggleCommand(args, ctx),
    })

    // Intercept edit/write proposals.
    pi.on('tool_call', async (event, ctx) => {
        if (!enabled) return
        if (event.toolName !== 'edit' && event.toolName !== 'write') return

        const input = event.input as EditArgs | WriteArgs
        const kind = event.toolName as 'edit' | 'write'

        // Non-interactive modes have no human to confirm. Still block so the
        // agent never edits; surface a clear reason. `custom()` is TUI-only;
        // in RPC it resolves to undefined and falls through to cancelled.
        if (!ctx.hasUI) {
            return {
                block: true,
                reason: `Guided Apply requires interactive (TUI) mode to confirm ${kind} for ${input.path}. Run pi in interactive mode or disable Guided Apply.`,
            }
        }

        const theme = ctx.ui.theme
        let beforeContent: string | undefined
        if (kind === 'edit') {
            beforeContent = await readFile(resolve(ctx.cwd, input.path), 'utf8')
        } else {
            try {
                beforeContent = await readFile(resolve(ctx.cwd, input.path), 'utf8')
            } catch {
                beforeContent = undefined
            }
        }
        const body =
            kind === 'edit'
                ? buildEditBody(input as EditArgs, beforeContent!, theme)
                : buildWriteBody(input as WriteArgs, theme)
        const title = `${kind}: ${input.path}  (${summarize(input as EditArgs | WriteArgs)})`

        const verdict = await ctx.ui.custom<Verdict>((tui, t, _kb, done) => {
            const review = new GuidedApplyReview(title, body, t)
            review.onDone = (v) => done(v)
            const tty = process.stdout as { rows?: number }
            review.setHeight(tty.rows ?? 24)
            return {
                render: (w: number) => {
                    review.setHeight((process.stdout as { rows?: number }).rows ?? 24)
                    return review.render(w)
                },
                invalidate: () => review.invalidate(),
                handleInput: (data: string) => {
                    review.handleInput(data)
                    tui.requestRender()
                },
            }
        })

        if (verdict === 'manual') {
            return {
                block: true,
                reason: await buildAppliedResult(kind, input, ctx.cwd, beforeContent),
            }
        }
        if (verdict === 'autoApply') {
            return
        }
        if (verdict === 'rejected') {
            return {
                block: true,
                reason: `User rejected the ${kind} to ${input.path}. The file was NOT changed. Ask the user what to adjust or propose a revised ${kind}.`,
            }
        }
        return {
            block: true,
            reason: `Cancelled by user. The ${kind} to ${input.path} was NOT applied. Wait for the user's next instruction.`,
        }
    })

    // Restore state on session start/resume.
    pi.on('session_start', async (_event, ctx) => {
        if (pi.getFlag('guided-apply') === true) enabled = true

        const entries = ctx.sessionManager.getEntries()
        const last = entries
            .filter(
                (e: { type: string; customType?: string }) =>
                    e.type === 'custom' && e.customType === STATE_KEY,
            )
            .pop() as { data?: { enabled?: boolean } } | undefined

        if (last?.data?.enabled !== undefined) {
            enabled = last.data.enabled
        }
        if (enabled) appendContextMessage(ctx)
        updateStatus(ctx)
    })
}
