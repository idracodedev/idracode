# Permissions, subagents and spending

## Permission modes

The permission mode decides what the agent may do without asking you. The current mode shows in the composer. Click it or press **Shift+Tab** to switch, and set the default for new agents under **Idra Settings › Behavior**.

| Mode | What the agent can do without asking |
| --- | --- |
| **Read only** | Read files. It can't edit files. Shell commands and tools from Pi packages ask first. |
| **Ask** (default) | Edit files. Edits apply right away and wait for your [review](reviewing-changes.md). Shell commands and package tools ask first. |
| **Auto** | Edit files. A reviewer model runs the commands and package tool calls it judges safe, and asks you about the rest. |
| **Full access** | Everything runs without asking. |

When the agent asks, you can **Run** the command, **Skip** it, or **Always allow** that command from now on.

### The reviewer model in Auto mode

In Auto mode a second model looks at each shell command and package tool call before it runs. It judges the call by what it does: harmless lookups such as `ls` or `grep` run, and anything whose effects it can't judge as safe comes to you with a short reason. Pick a fast, careful model for this under **Idra Settings › Models**. The reviewer sends the command and some context to that model's provider.

The reviewer is a convenience and does not sandbox commands. If a project or command matters, use **Ask** mode.

### Allowed commands

Commands on your allow-list run without asking in every mode, with any arguments. Add or remove them under **Idra Settings › Behavior**, or with **Always allow** in an approval prompt. Chained, piped or redirected commands are never covered by the allow-list. `tool:<name>` allows a tool from a Pi package.

## Background subagents

If you use a Pi package that runs subagents, such as [pi-subagents](https://www.npmjs.com/package/pi-subagents), Idra shows them in a sidebar beside the agent chat.

- Click a subagent to read its transcript, even while it is still working.
- Each one shows its cost, tokens and number of tool calls.
- Each command a subagent ran shows how it was checked: auto-allowed by the reviewer (hover for its reason), on your allow-list, full access, you allowed it, skipped or stopped.
- When a subagent needs your approval, the question appears in the main conversation.

## Spending limits

Set limits under **Idra Settings › Behavior**. Both are in US dollars at the models' list prices, and 0 means no limit.

- **Spending limit per agent.** When an agent goes over it, it stops. You can allow it the same amount again with **Allow More**.
- **Spending limit per day.** Covers all agents together, including Pi sessions you run in a terminal. It resets at midnight.

Background subagent runs count toward the agent that started them, including runs from sessions you have since closed. Idra checks the limits while they run, even when the main agent is idle, and stops background runs when a limit is reached. Use through a subscription login doesn't count toward the limits. The **Projects** view shows what agents in each project have spent, in total and today, and how much your subscriptions covered at list prices.

Costs are estimates from list prices. Your provider's bill is the real number. Usage is recorded when a model reply finishes, so a reply that is already on its way can take the spend a little past a limit.
