# macOS suspect verdict
## per-batch summary
[2m Test Files [22m [1m[32m1 passed[39m[22m[90m (1)[39m
[2m   Duration [22m 4.05s[2m (transform 784ms, setup 627ms, import 365ms, tests 3.00s, environment 0ms)[22m
[2m Test Files [22m [1m[32m1 passed[39m[22m[90m (1)[39m
[2m   Duration [22m 6.53s[2m (transform 2.98s, setup 1.03s, import 2.75s, tests 2.69s, environment 0ms)[22m
[2m Test Files [22m [1m[31m1 failed[39m[22m[90m (1)[39m
[2m   Duration [22m 582.96s[2m (transform 3.02s, setup 828ms, import 3.00s, tests 579.06s, environment 0ms)[22m
[2m Test Files [22m [1m[32m1 passed[39m[22m[90m (1)[39m
[2m   Duration [22m 128.59s[2m (transform 963ms, setup 756ms, import 453ms, tests 127.30s, environment 0ms)[22m
## failed / timed-out cases
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrecords Desktop Hosted run_shell cancel-before-claim as not-dispatched before executor entry
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrecords Desktop Hosted run_shell revoke-before-claim as not-dispatched before executor entry
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrecords Desktop Hosted run_shell authorization-change-before-claim as not-dispatched before executor entry
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mcancels a Desktop Hosted MCP tool while its user approval is pending
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrejects a Desktop Hosted toolkit.call when its capability descriptor changes during approval
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mcancels a Desktop Hosted toolkit.call while manual confirmation is pending
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mblocks a Desktop Hosted toolkit.call when cancel wins after permit consumption and before dispatch claim
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mblocks a Desktop Hosted toolkit.call when revoke wins after permit consumption and before dispatch claim
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mblocks a Desktop Hosted toolkit.call when authorization-change wins after permit consumption and before dispatch claim
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mkeeps a Desktop Hosted toolkit.call late success unknown after post-claim cancel
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mkeeps a Desktop Hosted toolkit.call late success unknown after post-claim revoke
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mkeeps a Desktop Hosted toolkit.call late success unknown after post-claim authorization-change
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mkeeps a Desktop Hosted run_shell post-claim side effect unknown after revoke
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mkeeps a Desktop Hosted run_shell post-claim side effect unknown after cancel
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mkeeps a Desktop Hosted run_shell post-claim side effect unknown after authorization-change
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mkeeps a Desktop Hosted run_shell post-claim side effect unknown after cancel
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mcancels a Desktop Hosted sensitive read_file while its real confirmation waiter is pending
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mcancels a Desktop Hosted sensitive list_directory while its real confirmation waiter is pending
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mcancels a Desktop Hosted sensitive grep while its real confirmation waiter is pending
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mwithholds a late Desktop Hosted 'read_file' result after post-claim 'request-cancel'
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mwithholds a late Desktop Hosted 'read_file' result after post-claim 'revoke'
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mwithholds a late Desktop Hosted 'read_file' result after post-claim 'authorization-change'
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mwithholds a late Desktop Hosted 'list_directory' result after post-claim 'request-cancel'
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mwithholds a late Desktop Hosted 'list_directory' result after post-claim 'revoke'
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mwithholds a late Desktop Hosted 'list_directory' result after post-claim 'authorization-change'
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mwithholds a late Desktop Hosted 'grep' result after post-claim 'request-cancel'
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mwithholds a late Desktop Hosted 'grep' result after post-claim 'revoke'
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mwithholds a late Desktop Hosted 'grep' result after post-claim 'authorization-change'
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks a Desktop write_file approval against the current target before dispatch
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks a Desktop edit_file approval against the current target before dispatch
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks Desktop browser authorization when enabled changes during confirmation
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks Desktop browser authorization when deniedActions changes during confirmation
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks Desktop browser authorization when actRequiresConfirm changes during confirmation
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks Desktop browser authorization when actSessionTrustEnabled changes during confirmation
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks a Desktop edit_file approval when its auto-approval threshold changes while waiting
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks a Hosted sensitive read after the approved file identity changes while confirmation is pending
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks a Hosted list_directory snapshot target after the approved target is replaced
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks a Hosted grep snapshot target after the approved target is replaced
[31m[1mError[22m: Test timed out in 15000ms.
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks a Desktop run_script approval when the timeout changes while waiting
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks a Desktop run_script approval when the JavaScript interpreter changes while waiting
[41m[1m FAIL [22m[49m [30m[43m electron [49m[39m electron/claudeStreamHandlers.hostedIntegration.test.ts[2m > [22mclaudeStreamHandlers Hosted production handoff[2m > [22mrechecks a Desktop run_shell approval when ShellConfig tightens the timeout while waiting
[31m[1mError[22m: Test timed out in 15000ms.
## last lines per batch (hang position)
--- .ci-debug/batch-control.log (tail)

[1m[30m[46m RUN [49m[39m[22m [36mv4.1.6 [39m[90m/Users/runner/work/SpaceAssistant/SpaceAssistant[39m

(node:23357) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m

[2m Test Files [22m [1m[32m1 passed[39m[22m[90m (1)[39m
[2m      Tests [22m [1m[32m195 passed[39m[22m[90m (195)[39m
[2m   Start at [22m 00:23:33
[2m   Duration [22m 4.05s[2m (transform 784ms, setup 627ms, import 365ms, tests 3.00s, environment 0ms)[22m

--- .ci-debug/batch-deferred.log (tail)

[1m[30m[46m RUN [49m[39m[22m [36mv4.1.6 [39m[90m/Users/runner/work/SpaceAssistant/SpaceAssistant[39m

(node:19339) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m[33m[39m[32m·[39m

[2m Test Files [22m [1m[32m1 passed[39m[22m[90m (1)[39m
[2m      Tests [22m [1m[32m12 passed[39m[22m[90m (12)[39m
[2m   Start at [22m 00:21:16
[2m   Duration [22m 6.53s[2m (transform 2.98s, setup 1.03s, import 2.75s, tests 2.69s, environment 0ms)[22m

--- .ci-debug/batch-hosted.log (tail)
    [90m   |[39m   [31m^[39m
    [90m5299|[39m     const startToken = `${toolCallId}-start`
    [90m5300|[39m     const modelId = Object.entries(MODEL_BASELINE).find(([, baseline])…

[31m[2m⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[17/41]⎯[22m[39m


[2m Test Files [22m [1m[31m1 failed[39m[22m[90m (1)[39m
[2m      Tests [22m [1m[31m40 failed[39m[22m[2m | [22m[1m[32m96 passed[39m[22m[90m (136)[39m
[2m   Start at [22m 00:11:32
[2m   Duration [22m 582.96s[2m (transform 3.02s, setup 828ms, import 3.00s, tests 579.06s, environment 0ms)[22m

--- .ci-debug/batch-projection.log (tail)
(Use `node --trace-warnings ...` to show where the warning was created)
(node:19643) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
(node:19643) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
[33m[39m[32m·[39m

[2m Test Files [22m [1m[32m1 passed[39m[22m[90m (1)[39m
[2m      Tests [22m [1m[32m11 passed[39m[22m[90m (11)[39m
[2m   Start at [22m 00:21:23
[2m   Duration [22m 128.59s[2m (transform 963ms, setup 756ms, import 453ms, tests 127.30s, environment 0ms)[22m

