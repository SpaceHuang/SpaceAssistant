import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ToolCallRecord } from '../../../shared/domainTypes'
import { getMcpStatusTranslationKey, ToolCallCard } from './ToolCallCard'

vi.mock('./ShikiHighlightedCode', () => ({
  ShikiHighlightedCode: ({ code, className }: { code: string; className?: string }) => (
    <div className={className}>
      <pre className="shiki">{code}</pre>
    </div>
  )
}))

vi.mock('../DetailPanel/DetailPanelContext', () => ({
  useDetailPanel: () => ({ openUrl: vi.fn().mockResolvedValue(undefined) })
}))

function writeRecord(status: ToolCallRecord['status'], extra: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: 'tool-1',
    toolName: 'write_file',
    input: { path: 'notes.txt', content: 'hello' },
    status,
    riskLevel: 'medium',
    ...extra
  }
}

describe('MCP status mapping', () => {
  it('keeps confirming distinct from failed', () => {
    expect(getMcpStatusTranslationKey('confirming')).toBe('mcp.statusAwaitingConfirm')
    expect(getMcpStatusTranslationKey('failed')).toBe('mcp.statusFailed')
    expect(getMcpStatusTranslationKey('failed', true)).toBe('mcp.statusInterrupted')
  })
})

describe('ToolCallCard approval explanations', () => {
  it('does not expose a desktop confirmation card for a WeChat confirmation', () => {
    render(<ToolCallCard record={writeRecord('confirming', {
      toolName: 'mcp_zhihu_search', input: { query: 'example' }, remoteConfirmation: 'wechat',
      mcp: { serverId: 'zhihu', serverName: '知乎MCP', originalToolName: 'zhihu_search' }
    })} onConfirm={vi.fn()} />)
    expect(screen.queryByRole('button', { name: '允许' })).toBeNull()
    expect(screen.queryByRole('button', { name: '拒绝' })).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('微信')
  })

  it('shows an actionable confirmation card for generic tools such as sensitive reads', () => {
    render(<ToolCallCard record={writeRecord('confirming', {
      toolName: 'read_file', input: { path: 'recovery-a.md' }
    })} onConfirm={vi.fn()} />)
    // read_file 走 ReadConfirmCard（与远端内联兜底卡收敛后的专用卡）：按钮文案为 confirm.read.*
    expect(screen.getByRole('button', { name: '允许读取' })).toBeDefined()
    expect(screen.getByRole('button', { name: '拒绝读取' })).toBeDefined()
    expect(screen.getByText(/recovery-a\.md/)).toBeDefined()
  })

  it.each(['grep', 'list_work_dirs'])('%s 路由的确认卡保留仅本次选择', (toolName) => {
    const onConfirm = vi.fn()
    render(<ToolCallCard record={writeRecord('confirming', {
      toolName, input: { path: '.', pattern: 'needle' }, allowReuseOnce: true
    })} onConfirm={onConfirm} />)
    const once = screen.getByRole('button', { name: /仅允许本次|Allow this time only|confirm\.write\.allowOnce/ })
    fireEvent.click(once)
    expect(onConfirm).toHaveBeenCalledWith(true, { reuse: 'once' })
  })

  it('shows a localized reason when script analysis is incomplete', () => {
    render(<ToolCallCard record={writeRecord('confirming', {
      toolName: 'run_script', input: { code: 'private script source' },
      approval: { schemaVersion: 1, approvalId: 'approval-1', attemptId: 'attempt-1', toolUseId: 'tool-1', answerer: 'user', status: 'awaiting-user', reason: { summary: 'script-path-unknown-confirm' }, requestedAt: 1, revision: 1 }
    })} onConfirm={vi.fn()} />)
    expect(screen.getByText('脚本分析不完整，请确认该操作。')).toBeDefined()
    expect(screen.getByText('脚本分析不完整，请确认该操作。').textContent).not.toContain('private script source')
  })

  it('shows a localized reason when the approved target changed before execution', () => {
    render(<ToolCallCard record={writeRecord('rejected', {
      approval: { schemaVersion: 1, approvalId: 'approval-2', attemptId: 'attempt-2', toolUseId: 'tool-1', answerer: 'policy', status: 'denied', cause: 'facts-changed', reason: { summary: 'POLICY_DENY' }, requestedAt: 1, settledAt: 2, revision: 2 }
    })} />)
    expect(screen.getByText('确认后目标发生变化，操作未执行。')).toBeDefined()
  })
})

describe('ToolCallCard file write expand behavior', () => {
  it('explains an unknown post-dispatch outcome and makes the error code secondary', () => {
    render(<ToolCallCard record={writeRecord('failed', {
      result: { success: false, executionOutcome: 'unknown-after-dispatch', executorEntry: 'entered', executionErrorCode: 'TOOL_TIMEOUT' }
    })} />)
    expect(screen.getByText(/调用可能已经生效/)).toBeDefined()
    expect(screen.getByText(/TOOL_TIMEOUT/)).toBeDefined()
  })

  it('失败结果优先显示 userMessage 而非机器错误码', () => {
    render(
      <ToolCallCard
        record={{
          id: 'tool-failure-message', toolName: 'run_script', input: { code: 'raise' },
          status: 'failed', riskLevel: 'high',
          result: { success: false, error: 'SCRIPT_PROCESS_EXIT', userMessage: '脚本执行失败，请检查代码后重试' }
        }}
      />
    )
    expect(screen.getByText('脚本执行失败，请检查代码后重试')).toBeDefined()
    expect(screen.queryByText('SCRIPT_PROCESS_EXIT')).toBeNull()
  })
  it('does not let automatic collapse fight search focus', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    render(
      <ToolCallCard
        record={{
          id: 'tool-focus',
          toolName: 'run_shell',
          input: { command: 'echo hello' },
          status: 'completed',
          riskLevel: 'low',
          result: { success: true },
          completedAt: Date.now()
        }}
        focus
      />
    )
    await waitFor(() => expect(document.querySelector('.tool-row--expanded')).not.toBeNull())
  })

  it('shows write confirm card with icon actions while confirming', () => {
    render(
      <ToolCallCard
        record={writeRecord('confirming', {
          confirmDiff: { oldContent: '', newContent: 'hello', oldPath: 'notes.txt' }
        })}
        onConfirm={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: '允许写入' })).toBeDefined()
    expect(screen.getByRole('button', { name: '拒绝写入' })).toBeDefined()
    expect(screen.getByText(/写入「notes\.txt」/)).toBeDefined()
    expect(document.querySelector('.write-confirm-card')).not.toBeNull()
  })

  it('shows write success card after completion', () => {
    const onOpenFile = vi.fn()
    const { rerender } = render(
      <ToolCallCard
        record={writeRecord('confirming')}
        onConfirm={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: '允许写入' })).toBeDefined()

    rerender(
      <ToolCallCard
        record={writeRecord('completed', {
          result: { success: true },
          completedAt: Date.now(),
          confirmDiff: { oldContent: '', newContent: 'hello', oldPath: 'notes.txt' }
        })}
        onOpenFile={onOpenFile}
      />
    )
    expect(screen.queryByRole('button', { name: '允许写入' })).toBeNull()
    expect(document.querySelector('.write-success-card')).not.toBeNull()
    expect(document.querySelector('.write-success-card__name')?.textContent).toBe('notes.txt')
    fireEvent.click(screen.getByRole('button', { name: '查看' }))
    expect(onOpenFile).toHaveBeenCalledWith('notes.txt')
  })

  it('keeps list_directory collapsed by default when completed', () => {
    render(
      <ToolCallCard
        record={{
          id: 'tool-2',
          toolName: 'list_directory',
          input: { path: 'src' },
          status: 'completed',
          riskLevel: 'low',
          result: { success: true, data: [{ name: 'a.ts', type: 'file' }] },
          completedAt: Date.now()
        }}
      />
    )
    expect(document.querySelector('.tool-row--expanded')).toBeNull()
    expect(document.querySelector('.tool-row-detail--collapsed')).not.toBeNull()
  })

  it('calls onConfirm when allow or deny icon is clicked', () => {
    const onConfirm = vi.fn()
    render(
      <ToolCallCard record={writeRecord('confirming')} onConfirm={onConfirm} />
    )
    fireEvent.click(screen.getByRole('button', { name: '允许写入' }))
    expect(onConfirm).toHaveBeenCalledWith(true, {})
    fireEvent.click(screen.getByRole('button', { name: '拒绝写入' }))
    expect(onConfirm).toHaveBeenCalledWith(false, {})
  })

  it('does not show per-card cancel while browser is executing', () => {
    render(
      <ToolCallCard
        record={{
          id: 'tool-browser-exec',
          toolName: 'browser',
          input: { action: 'navigate', mode: 'open', url: 'https://example.com' },
          status: 'executing',
          riskLevel: 'medium'
        }}
        onCancel={vi.fn()}
      />
    )
    expect(screen.queryByRole('button', { name: '取消执行' })).toBeNull()
  })

  it('does not show per-card cancel while run_shell is executing', () => {
    render(
      <ToolCallCard
        record={{
          id: 'tool-shell-exec',
          toolName: 'run_shell',
          input: { command: 'npm test' },
          status: 'executing',
          riskLevel: 'medium'
        }}
        onCancel={vi.fn()}
      />
    )
    expect(screen.queryByRole('button', { name: '取消执行' })).toBeNull()
  })

  it('does not show per-card cancel while browser_detect is executing', () => {
    render(
      <ToolCallCard
        record={{
          id: 'tool-detect-exec',
          toolName: 'browser_detect',
          input: {},
          status: 'executing',
          riskLevel: 'low'
        }}
        onCancel={vi.fn()}
      />
    )
    expect(screen.queryByRole('button', { name: '取消执行' })).toBeNull()
  })

  it('does not show per-card cancel while grep is executing', () => {
    render(
      <ToolCallCard
        record={{
          id: 'tool-grep-exec',
          toolName: 'grep',
          input: { pattern: 'foo' },
          status: 'executing',
          riskLevel: 'low'
        }}
        onCancel={vi.fn()}
      />
    )
    expect(screen.queryByRole('button', { name: '取消执行' })).toBeNull()
  })

  it('collapses browser_detect row when detection completes successfully', () => {
    const { rerender, container } = render(
      <ToolCallCard
        record={{
          id: 'tool-detect',
          toolName: 'browser_detect',
          input: {},
          status: 'executing',
          riskLevel: 'low'
        }}
      />
    )
    expect(container.querySelector('.tool-row--expanded')).toBeNull()
    expect(container.querySelector('.tool-row-detail')).toBeNull()

    rerender(
      <ToolCallCard
        record={{
          id: 'tool-detect',
          toolName: 'browser_detect',
          input: {},
          status: 'completed',
          riskLevel: 'low',
          result: {
            success: true,
            data: {
              canInitialize: false,
              primaryFailure: 'chromium_missing',
              errors: ['Chromium 浏览器未安装']
            }
          },
          completedAt: Date.now()
        }}
      />
    )
    expect(container.querySelector('.tool-row--expanded')).toBeNull()
    expect(container.querySelector('.tool-row-detail--collapsed')).not.toBeNull()
  })

  it('keeps browser_detect row expanded when detection fails', () => {
    render(
      <ToolCallCard
        record={{
          id: 'tool-detect-fail',
          toolName: 'browser_detect',
          input: {},
          status: 'failed',
          riskLevel: 'low',
          result: { success: false, error: '检测超时' }
        }}
      />
    )
    expect(document.querySelector('.tool-row--expanded')).not.toBeNull()
    expect(screen.getByText('检测超时')).toBeDefined()
  })

  it('keeps browser list row collapsed except confirm card', () => {
    const cases: ToolCallRecord[] = [
      {
        id: 'nav',
        toolName: 'browser',
        input: { action: 'navigate', mode: 'open', url: 'https://example.com' },
        status: 'executing',
        riskLevel: 'medium'
      },
      {
        id: 'extract',
        toolName: 'browser',
        input: { action: 'extract', instruction: 'get titles' },
        status: 'executing',
        riskLevel: 'medium'
      },
      {
        id: 'failed',
        toolName: 'browser',
        input: { action: 'observe', instruction: 'x' },
        status: 'failed',
        riskLevel: 'medium',
        result: { success: false, error: '失败' }
      }
    ]
    for (const record of cases) {
      const { container, unmount } = render(<ToolCallCard record={record} />)
      expect(container.querySelector('.tool-row--expanded')).toBeNull()
      if (record.status === 'failed') {
        expect(container.querySelector('.tool-row-detail--collapsed')).not.toBeNull()
      } else {
        expect(container.querySelector('.tool-row-detail')).toBeNull()
      }
      unmount()
    }
  })

  it('still shows per-card cancel for other tools while executing', () => {
    const onCancel = vi.fn()
    render(
      <ToolCallCard
        record={{
          id: 'tool-script',
          toolName: 'run_script',
          input: { code: 'print(1)' },
          status: 'executing',
          riskLevel: 'high'
        }}
        onCancel={onCancel}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '取消执行' }))
    expect(onCancel).toHaveBeenCalled()
  }, 15_000)

  it('shows browser confirm card with URL while confirming navigate', () => {
    render(
      <ToolCallCard
        record={{
          id: 'tool-browser',
          toolName: 'browser',
          input: { action: 'navigate', mode: 'open', url: 'https://www.zhihu.com/billboard' },
          status: 'confirming',
          riskLevel: 'medium'
        }}
        onConfirm={vi.fn()}
      />
    )
    expect(document.querySelector('.browser-confirm-card')).not.toBeNull()
    expect(screen.getByText('https://www.zhihu.com/billboard')).toBeDefined()
    expect(screen.getByRole('button', { name: '确认操作' })).toBeDefined()
  })
})

const plainShellCardProps = {
  shellConfig: { enabled: false, shellDefaultTimeoutSec: 300, outputMode: 'plain' as const }
}

const terminalShellCardProps = {
  shellConfig: { enabled: true, shellDefaultTimeoutSec: 300, outputMode: 'terminal' as const }
}

function shellRecord(status: ToolCallRecord['status'], extra: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: 'tool-shell',
    toolName: 'run_shell',
    input: { command: 'npm install' },
    status,
    riskLevel: 'medium',
    ...extra
  }
}

describe('ToolCallCard run_shell output display', () => {
  it('shows live progressOutput while executing', () => {
    render(
      <ToolCallCard
        record={shellRecord('executing', { progressOutput: 'added 47 packages in 3s' })}
        {...plainShellCardProps}
      />
    )
    fireEvent.click(document.querySelector('.tool-row__main')!)
    expect(screen.getByText(/added 47 packages/)).toBeDefined()
    expect(document.querySelector('.shell-output--live')).not.toBeNull()
    expect(screen.queryByText(/"exitCode"/)).toBeNull()
  })

  it('uses plain live output for progressOutput when outputMode is terminal', () => {
    render(
      <ToolCallCard
        record={shellRecord('executing', { progressOutput: 'added 47 packages in 3s' })}
        {...terminalShellCardProps}
      />
    )
    fireEvent.click(document.querySelector('.tool-row__main')!)
    expect(screen.getByText(/added 47 packages/)).toBeDefined()
    expect(document.querySelector('.shell-output--live')).not.toBeNull()
    expect(document.querySelector('.shell-terminal-host')).toBeNull()
  })

  it('shows formatted stdout when completed', () => {
    render(
      <ToolCallCard
        record={shellRecord('completed', {
          result: {
            success: true,
            data: { stdout: 'On branch main\nnothing to commit', stderr: '', exitCode: 0 }
          },
          completedAt: Date.now()
        })}
        {...plainShellCardProps}
      />
    )
    fireEvent.click(document.querySelector('.tool-row__main')!)
    expect(screen.getByText(/On branch main/)).toBeDefined()
    expect(screen.queryByText(/"exitCode"/)).toBeNull()
  })

  it('shows stderr on failed run_shell without generic error message', () => {
    render(
      <ToolCallCard
        record={shellRecord('failed', {
          result: {
            success: false,
            error: '命令执行失败（退出码: 1）',
            data: { stdout: '', stderr: 'error TS2322: type mismatch', exitCode: 1 }
          },
          completedAt: Date.now()
        })}
        {...plainShellCardProps}
      />
    )
    expect(screen.getByText(/退出码 1/)).toBeDefined()
    expect(screen.getByText(/error TS2322/)).toBeDefined()
    expect(screen.queryByText('命令执行失败（退出码: 1）')).toBeNull()
  })

  it('shows the command for an interrupted run_shell whose result is unknown', () => {
    render(
      <ToolCallCard
        record={shellRecord('failed', {
          input: { command: 'sleep 60' },
          interrupted: true,
          result: {
            success: false,
            error: 'The tool may have executed, but its result could not be confirmed.',
            executionOutcome: 'unknown-after-dispatch'
          }
        })}
        {...plainShellCardProps}
      />
    )
    expect(screen.getByText('sleep 60', { selector: '.tool-row__label' })).toBeDefined()
    expect(screen.getByText('已中止')).toBeDefined()
    expect(document.querySelector('.tool-row-detail__inner pre')).toBeNull()
    expect(screen.queryByText(/justification|timeout/)).toBeNull()
  })

  it('keeps read-only shell command collapsed by default when completed', () => {
    render(
      <ToolCallCard
        record={shellRecord('completed', {
          input: { command: 'git status' },
          result: {
            success: true,
            data: { stdout: 'On branch main', stderr: '', exitCode: 0 }
          },
          completedAt: Date.now()
        })}
        {...plainShellCardProps}
      />
    )
    expect(document.querySelector('.tool-row--expanded')).toBeNull()
    expect(document.querySelector('.tool-row-detail--collapsed')).not.toBeNull()
    fireEvent.click(screen.getByRole('button'))
    expect(document.querySelector('.tool-row--expanded')).not.toBeNull()
    expect(screen.getByText(/On branch main/)).toBeDefined()
  })

  it('keeps silent shell command collapsed', () => {
    render(
      <ToolCallCard
        record={shellRecord('completed', {
          input: { command: 'git status' },
          result: {
            success: true,
            data: { stdout: '', stderr: '', exitCode: 0 }
          },
          completedAt: Date.now()
        })}
        {...plainShellCardProps}
      />
    )
    expect(screen.getByText('已完成（无输出）')).toBeDefined()
    expect(document.querySelector('.tool-row-detail')).toBeNull()
  })

  it('does not show external terminal hint for normal commands', () => {
    render(
      <ToolCallCard
        record={shellRecord('executing', { progressOutput: 'added 47 packages', input: { command: 'npm install' } })}
        {...plainShellCardProps}
      />
    )
    expect(document.querySelector('.shell-tui-fallback')).toBeNull()
  })

  it('shows external terminal hint for interactive TUI commands', () => {
    render(
      <ToolCallCard
        record={shellRecord('failed', { input: { command: 'less README.md' }, result: { success: false, error: 'SHELL_INTERACTIVE_TTY_REQUIRED', data: { caseId: 'SHELL-CAPABILITY-001', tuiMatch: { program: 'less', rule: 'direct-program' } } } })}
        workDir="E:\\work"
        {...terminalShellCardProps}
      />
    )
    expect(document.querySelector('.shell-tui-fallback')).not.toBeNull()
    expect(document.querySelector('.shell-tui-fallback')?.textContent).toMatch(/交互式终端/)
    expect(document.querySelector('.shell-tui-fallback')?.textContent).toContain('less')
    expect(screen.getByRole('button', { name: '在工作目录打开终端' })).toBeDefined()
    expect(document.querySelector('.shell-terminal-host')).toBeNull()
  })

  it('renders structured undetectable notice and split-command advice', () => {
    render(
      <ToolCallCard
        record={shellRecord('failed', { result: { success: false, error: 'SHELL_TUI_UNDETECTABLE', data: { tuiUndetectable: { reason: 'nested-command-unresolvable', program: 'less' } } } })}
        workDir="/tmp/work"
        {...terminalShellCardProps}
      />
    )
    expect(document.querySelector('.shell-tui-fallback')?.textContent).toContain('拆分')
    expect(screen.getByRole('button', { name: '在工作目录打开终端' })).toBeDefined()
    expect(document.querySelector('.shell-terminal-host')).toBeNull()
  })

  it('executing 阶段即使命令含 TUI 名称也不显示 fallback 卡', () => {
    render(
      <ToolCallCard
        record={shellRecord('executing', { input: { command: 'less README.md' } })}
        {...terminalShellCardProps}
      />
    )
    expect(document.querySelector('.shell-tui-fallback')).toBeNull()
  })

  it('still shows ShellConfirmCard while confirming', () => {
    render(
      <ToolCallCard
        record={shellRecord('confirming', { input: { command: 'rm -rf /tmp/test' } })}
        onConfirm={vi.fn()}
      />
    )
    expect(document.querySelector('.shell-confirm-card')).not.toBeNull()
    expect(document.querySelector('.shell-output')).toBeNull()
  })

  it('shows ScriptConfirmCard while run_script is confirming', () => {
    render(
      <ToolCallCard
        record={{
          id: 'script-tool',
          toolName: 'run_script',
          input: { code: 'print("hello")' },
          status: 'confirming',
          riskLevel: 'high'
        }}
        onConfirm={vi.fn()}
      />
    )
    expect(document.querySelector('.script-confirm-card')).not.toBeNull()
    expect(screen.getByRole('button', { name: '确认运行' })).toBeDefined()
    expect(document.querySelector('.tool-row-detail')).toBeNull()
  })

  it('shows script code and stdout when completed run_script is expanded', () => {
    render(
      <ToolCallCard
        record={{
          id: 'script-auto',
          toolName: 'run_script',
          input: { code: 'print("hello")' },
          status: 'completed',
          riskLevel: 'high',
          result: {
            success: true,
            data: { exitCode: 0, stdout: 'hello\n', stderr: '' }
          }
        }}
      />
    )
    expect(document.querySelector('.tool-row--clickable')).not.toBeNull()
    fireEvent.click(document.querySelector('.tool-row__main')!)
    expect(document.querySelector('.tool-row-detail--open')).not.toBeNull()
    expect(document.querySelector('.tool-row-detail__script-code .shiki')?.textContent).toContain('print("hello")')
    expect(screen.getByText('hello')).toBeDefined()
    expect(document.querySelector('.sa-chat-inset-code')).toBeNull()
  })

  it('shows script code when completed run_script has no output', () => {
    render(
      <ToolCallCard
        record={{
          id: 'script-silent',
          toolName: 'run_script',
          input: { code: 'import os\nos.makedirs("tmp")' },
          status: 'completed',
          riskLevel: 'high',
          result: {
            success: true,
            data: { exitCode: 0, stdout: '', stderr: '' }
          }
        }}
      />
    )
    fireEvent.click(document.querySelector('.tool-row__main')!)
    expect(document.querySelector('.tool-row-detail__script-code .shiki')?.textContent).toContain('os.makedirs')
    expect(document.querySelector('.shell-output')).toBeNull()
  })

  it('shows LarkCliConfirmCard while run_lark_cli is confirming', () => {
    render(
      <ToolCallCard
        record={{
          id: 'lark-tool',
          toolName: 'run_lark_cli',
          input: { args: ['message', 'search', '--query', 'hello'] },
          status: 'confirming',
          riskLevel: 'high'
        }}
        onConfirm={vi.fn()}
      />
    )
    expect(document.querySelector('.lark-cli-confirm-card')).not.toBeNull()
    expect(screen.getByRole('button', { name: '确认飞书命令' })).toBeDefined()
    expect(document.querySelector('.tool-row-detail')).toBeNull()
  })
})

const terminalWrite = vi.fn()
const terminalDispose = vi.fn()

vi.mock('@xterm/xterm', () => {
  class Terminal {
    cols = 80
    rows = 24
    loadAddon = vi.fn()
    open = vi.fn()
    write = terminalWrite
    clear = vi.fn()
    resize = vi.fn()
    dispose = terminalDispose
    scrollToBottom = vi.fn()
    onScroll = vi.fn(() => ({ dispose: vi.fn() }))
    attachCustomKeyEventHandler = vi.fn()
    hasSelection = vi.fn(() => false)
    getSelection = vi.fn(() => '')
    buffer = {
      active: {
        length: 1,
        baseY: 0,
        viewportY: 0,
        getLine: () => ({ translateToString: () => 'line' })
      }
    }
  }
  return { Terminal }
})

vi.mock('@xterm/addon-fit', () => {
  class FitAddon {
    fit = vi.fn()
    proposeDimensions = vi.fn(() => ({ cols: 80, rows: 24 }))
  }
  return { FitAddon }
})

vi.mock('@xterm/addon-serialize', () => {
  class SerializeAddon {
    serialize = vi.fn(() => 'serialized')
  }
  return { SerializeAddon }
})

describe('ToolCallCard run_shell terminal trust notice (M3)', () => {
  const suspectTerminalRecord = () =>
    shellRecord('completed', {
      result: {
        success: true,
        data: {
          stdout: '乱码',
          stderr: '',
          exitCode: 0,
          outputTrust: 'suspect',
          terminalScrollback: { cols: 80, rows: 24, serialized: 'snap' }
        }
      },
      completedAt: Date.now()
    })

  it('终端模式完成态必须展示 outputTrust=suspect 警告', async () => {
    render(
      <ToolCallCard
        record={suspectTerminalRecord()}
        messageId="msg-shell"
        {...terminalShellCardProps}
      />
    )
    fireEvent.click(document.querySelector('.tool-row__main')!)
    expect(screen.getByRole('status').textContent).toContain('输出编码可疑')
    await waitFor(() => expect(document.querySelector('.shell-terminal-host')).not.toBeNull())
  })
})

describe('ToolCallCard run_shell terminal collapse', () => {
  it('keeps live terminal mounted when collapsed during execution', () => {
    terminalWrite.mockClear()
    const raw = Buffer.from('downloading packages\n').toString('base64')
    render(
      <ToolCallCard
        record={shellRecord('executing', { progressOutputRaw: raw })}
        {...terminalShellCardProps}
      />
    )
    expect(document.querySelector('.shell-terminal-host')).not.toBeNull()
    const detail = document.querySelector('.tool-row-detail')
    expect(detail?.classList.contains('tool-row-detail--open')).toBe(true)
    fireEvent.click(document.querySelector('.tool-row__main')!)
    expect(document.querySelector('.tool-row-detail')?.classList.contains('tool-row-detail--collapsed')).toBe(true)
    expect(detail?.getAttribute('aria-hidden')).toBe('true')
    expect(document.querySelector('.shell-terminal-host')).not.toBeNull()
  })
})

describe('ToolCallCard deferred stringify', () => {
  it('does not JSON.stringify large input while collapsed', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const bigInput = { path: 'src', entries: Array.from({ length: 50 }, (_, i) => ({ name: `f${i}.ts` })) }
    render(
      <ToolCallCard
        record={{
          id: 'tool-big',
          toolName: 'list_directory',
          input: bigInput,
          status: 'completed',
          riskLevel: 'low',
          result: { success: true, data: bigInput.entries },
          completedAt: Date.now()
        }}
      />
    )
    expect(document.querySelector('.tool-row--expanded')).toBeNull()
    const callsOnInput = stringifySpy.mock.calls.filter((c) => c[0] === bigInput)
    expect(callsOnInput.length).toBe(0)
    stringifySpy.mockRestore()
  })
describe('ToolCallCard toolkit 凭据净化（v2 评审 R1 / v3 建议 5 回归）', () => {
  it('确认窗口内搜索兜底渲染的 toolkit 入参文本不落明文（v3 评审 S + R1 联合回归）', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    const { container } = render(
      <ToolCallCard
        record={{
          id: 'toolkit-r1',
          toolName: 'toolkit_call',
          status: 'confirming',
          riskLevel: 'high',
          input: {
            id: 'action.mcp.add',
            params: { name: 'scys', accessToken: 'ghp_leakcheck123', env: { API_TOKEN: 'tok-leak' } }
          }
        }}
        onConfirm={vi.fn()}
        messageId="msg-1"
        activeSearchTarget={{
          messageId: 'msg-1',
          fragmentId: 'msg-1|tool-input:toolkit-r1',
          start: 0,
          end: 5,
          order: { kind: 'live', createdAt: 1 },
          source: { kind: 'tool-input', toolUseId: 'toolkit-r1' },
          renderStrategy: 'anchored-text',
          revealPath: { toolUseId: 'toolkit-r1', toolSection: 'input' },
          // 生产中该文本来自 chatSearchFragments 的净化片段（v3 评审 S 修复后的 corpus）
          searchableText:
            '{\n  "id": "action.mcp.add",\n  "params": { "name": "scys", "accessToken": true }\n}'
        }}
      />
    )
    // 搜索兜底 pre 渲染的是净化后的片段文本（锚点断言：确有内容渲染，防假绿）
    await waitFor(() => {
      const pre = container.querySelector('.sa-search-reveal-source')
      expect(pre?.textContent ?? '').toContain('action.mcp.add')
    })
    expect(container.textContent).not.toContain('ghp_leakcheck123')
    expect(container.textContent).not.toContain('tok-leak')
    expect(container.textContent).toContain('scys')
  })
})

it('renders MCP request before execution timing and result', async () => {
  const { container } = render(
    <ToolCallCard
      record={{
        id: 'mcp-order',
        toolName: 'mcp_analytics_query',
        input: { sql_command: 'SELECT * FROM events' },
        status: 'completed',
        riskLevel: 'low',
        startedAt: 1,
        completedAt: 2,
        result: { success: true, data: { content: [{ type: 'text', text: '{"ok":true}' }] } }
      }}
      messageId="mcp-order-message"
    />
  )
  fireEvent.click(container.querySelector('.tool-row__main')!)
  const detail = container.querySelector('.tool-row-detail__inner')!
  const request = detail.querySelector('[data-search-fragment-id*="tool-input"]')
  const result = detail.querySelector('[data-search-fragment-id*="tool-result"]')
  expect(request).toBeTruthy()
  expect(result).toBeTruthy()
  expect(detail.textContent!.indexOf('SELECT * FROM events')).toBeLessThan(detail.textContent!.indexOf('复制结果'))
})
it('completed 展开态的 paramPreview 凭据不落 DOM（v2 评审 R1 主路径回归）', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    const { container } = render(
      <ToolCallCard
        record={{
          id: 'toolkit-r1-completed',
          toolName: 'toolkit_call',
          status: 'completed',
          riskLevel: 'high',
          input: {
            id: 'action.mcp.add',
            params: { name: 'scys', accessToken: 'ghp_leakcheck123' }
          },
          completedAt: Date.now()
        }}
        focus
      />
    )
    await waitFor(() => {
      const pre = container.querySelector('.sa-command-inset')
      expect(pre?.textContent ?? '').toContain('action.mcp.add')
    })
    expect(container.textContent).not.toContain('ghp_leakcheck123')
  })
})

describe('ToolCallCard 回退原因 banner（§8.5：确认态统一层级）', () => {
  it('write_file 确认卡显示回退原因 banner', () => {
    render(
      <ToolCallCard
        record={writeRecord('confirming', {
          autoApproveFallback: { reason: '等待超时', reasonCode: 'approval_timeout' },
          confirmDiff: { oldContent: '', newContent: 'hello', oldPath: 'notes.txt' }
        })}
        onConfirm={vi.fn()}
      />
    )
    expect(screen.getByText(/自动处理未完成/)).toBeDefined()
    expect(screen.getByText(/等待超时/)).toBeDefined()
  })

  it('run_shell 确认卡显示回退原因 banner（非文件类不再丢失原因）', () => {
    render(
      <ToolCallCard
        record={{
          id: 'tool-shell-fb', toolName: 'run_shell', input: { command: 'curl example.com' },
          status: 'confirming', riskLevel: 'high',
          autoApproveFallback: { reason: '服务暂不可用', reasonCode: 'approval_unavailable' }
        }}
        onConfirm={vi.fn()}
      />
    )
    expect(screen.getByText(/自动处理未完成/)).toBeDefined()
    expect(screen.getByText(/服务暂不可用/)).toBeDefined()
  })

  it('MCP 确认卡显示回退原因 banner', () => {
    render(
      <ToolCallCard
        record={{
          id: 'tool-mcp-fb', toolName: 'mcp_demo', input: {},
          status: 'confirming', riskLevel: 'medium',
          mcp: { serverId: 's1', serverName: 'demo', originalToolName: 'demo_tool' },
          autoApproveFallback: { reason: '等待超时', reasonCode: 'approval_timeout' }
        } as ToolCallRecord}
        onConfirm={vi.fn()}
        sessionId="s"
      />
    )
    expect(screen.getByText(/自动处理未完成/)).toBeDefined()
  })
})

describe('ToolCallCard 回退后卡片可交互（§5.8）', () => {
  it('autoAnswerer 显式 false：恢复交互按钮而非只读「自动审批中」块', () => {
    render(
      <ToolCallCard
        record={writeRecord('confirming', {
          autoAnswerer: false,
          autoApproveFallback: { reason: '服务暂不可用', reasonCode: 'approval_unavailable' },
          confirmDiff: { oldContent: '', newContent: 'hello', oldPath: 'notes.txt' }
        })}
        onConfirm={vi.fn()}
      />
    )
    expect(screen.queryByText(/正在由审批 Agent 自动裁决/)).toBeNull()
    expect(screen.getByRole('button', { name: '允许写入' })).toBeDefined()
    expect(screen.getByRole('button', { name: '拒绝写入' })).toBeDefined()
  })

  it('autoAnswerer true：仍为只读「自动审批中」块（既有 H1 行为锚点）', () => {
    render(
      <ToolCallCard
        record={writeRecord('confirming', { autoAnswerer: true })}
        onConfirm={vi.fn()}
      />
    )
    expect(screen.getByText(/正在由审批 Agent 自动裁决/)).toBeDefined()
    expect(screen.queryByRole('button', { name: '允许写入' })).toBeNull()
  })

  it.each([
    ['wechat', '等待微信回复确认'],
    ['feishu', '等待飞书回复确认']
  ] as const)('%s 人工确认显示远程等待说明，不渲染桌面批准按钮', (remoteConfirmation, message) => {
    render(
      <ToolCallCard
        record={writeRecord('confirming', { remoteConfirmation })}
        onConfirm={vi.fn()}
      />
    )
    expect(screen.getByText(message)).toBeDefined()
    expect(screen.queryByRole('button', { name: '允许写入' })).toBeNull()
    expect(screen.queryByRole('button', { name: '拒绝写入' })).toBeNull()
  })

  it('ShellConfirmCard / ScriptConfirmCard 展示宿主投影的隔离模式提示且忽略伪造的模型入参', () => {
    const { container } = render(
      <>
        <ToolCallCard
          record={writeRecord('confirming', {
            id: 'shell-iso-1',
            toolName: 'run_shell',
            executionIsolation: 'sandboxed',
            input: { command: 'npm test', executionIsolation: 'unsandboxed' }
          })}
          onConfirm={vi.fn()}
        />
        <ToolCallCard
          record={writeRecord('confirming', {
            id: 'script-iso-1',
            toolName: 'run_script',
            input: { code: 'print(1)', executionIsolation: 'sandboxed' }
          })}
          onConfirm={vi.fn()}
        />
      </>
    )
    expect(screen.getByText(/沙箱隔离|Sandboxed/)).toBeDefined()
    expect(screen.getByText(/未启用沙箱|Unsandboxed/)).toBeDefined()
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(0)
  })
})
