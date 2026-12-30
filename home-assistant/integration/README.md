# Upkeep for Home Assistant

[Upkeep](https://upkeep.timmo.dev) keeps your repositories up to date and shows
what needs doing. This integration lets you talk to it from Home Assistant's
speakers and chat, and shows what it's waiting on and what it's running.

- **Talk to it:** a conversation agent that sends what you say to Upkeep and
  speaks its reply. An answer that takes longer is announced on the speaker you
  asked.
- **See what it needs:** how many decisions wait for you, whether one needs you
  now, and an event for each new one.
- **See what it's doing:** the agents working and the automations running, on
  each machine and for each coordinator.

It needs Home Assistant 2026.10 or newer, and an Upkeep server Home Assistant can
reach. If the server is too old, setting up says to update it.

<!-- ha-marketplace:exclude-start -->

## Installing

[![Open your Home Assistant instance and open a repository in the Marketplace.](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=timmo001&repository=ha-integration-upkeep&category=integration)

Or, in Home Assistant, open the Marketplace, add
`https://github.com/timmo001/ha-integration-upkeep` as a custom repository of
the Integration type, then install Upkeep and restart Home Assistant.

This repository is published from
[timmo001/upkeep](https://github.com/timmo001/upkeep), where the integration is
written. Report issues and send changes there. Its versions are Upkeep's own,
with gaps where the integration didn't change.

<!-- ha-marketplace:exclude-end -->

## Setting up

[![Open your Home Assistant instance and start setting up a new integration.](https://my.home-assistant.io/badges/config_flow_start.svg)](https://my.home-assistant.io/redirect/config_flow_start/?domain=upkeep)

Home Assistant finds an Upkeep server that announces itself on your network.
Otherwise add **Upkeep** under **Settings > Devices & services** and type its
address. Then type a pairing code.

| Field        | What to type                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| Address      | The whole address you open Upkeep at, such as `https://upkeep.example.com`. HTTPS is tried without one. |
| Pairing code | The code Upkeep makes, see below. It works once, for ten minutes.                                       |

To make a code, open **Settings > Tokens and pairing > Pair a phone, machine,
light user or Home Assistant** in Upkeep, choose **Home Assistant**, then
**Start pairing**.

The code gives Home Assistant a token of its own kind. It can send requests and
read the counts below. It can't answer a decision, or read what one says.

To move to another address, choose **Reconfigure** and pair again. If Upkeep
announces a new address by itself, Home Assistant shows you both and changes
nothing until you confirm.

### Options

| Option           | What it does                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Wait for a reply | How long a speaker waits, from 5 to 120 seconds, 20 unless you change it. After that it says it will tell you when it's done. |

A typed chat, or an automation, always waits two minutes. After that it says
it's still waiting on Upkeep.

## Talking to Upkeep

Choose **Upkeep** as the conversation agent of a voice assistant, under
**Settings > Voice assistants**. Keep **Prefer handling commands locally** on, so
Home Assistant still turns your lights on by itself and only sends the rest.

Upkeep gets your words, the speaker and its room. A reply that ends with a
question keeps the microphone open for your answer. Code, tables and links
aren't read aloud: the full answer goes in your notifications.

When a reply takes longer than the wait, it's announced on the speaker you
asked, up to ten minutes later, even if Home Assistant restarts in between.
Upkeep announces later ones itself.

## Devices and entities

Entities marked _off_ are there to turn on.

**Upkeep**, the server:

| Entity                     | What it shows                                                                                             |
| -------------------------- | --------------------------------------------------------------------------------------------------------- |
| Upkeep                     | The conversation agent                                                                                    |
| Needs you now              | On while a permission or an urgent decision waits                                                         |
| Decisions waiting          | Everything in Upkeep's Decisions. What waits only in the Plannotator Inbox is counted apart               |
| Inbox questions waiting    | Open questions and other things waiting in the Plannotator Inbox, leaving out what Decisions counts       |
| Personal decisions waiting | The personal ones, _off_                                                                                  |
| Work decisions waiting     | The work ones, _off_                                                                                      |
| New decision               | An event for each new one. Its type is the kind, with the id, area, coordinator and urgency as attributes |
| Agents working             | Every agent working, coordinators included                                                                |
| Automations running        | Automation runs on a step, _off_                                                                          |
| Last backup                | When the newest good backup was made                                                                      |
| Connected                  | Whether Home Assistant is connected to Upkeep                                                             |

**Upkeep on** a machine, for each machine that works for Upkeep: Connected,
Agents working, and Automations running (_off_).

A **coordinator**, for each active one: Decisions waiting, Working, which is on
while it or any of its agents works, and Agents working (_off_), which leaves
the coordinator itself out.

Machines and coordinators appear and go as they do in Upkeep.

The kinds of a new decision are `asks_you`, `decision`, `failure`, `landing`,
`output`, `permission`, `review`, `unowned_session` and `wiki_change`, and
`other` for one the integration doesn't know yet.

### How it's updated

Upkeep sends each change as it happens, at most every five seconds. Nothing is
polled. While the connection is down everything but Connected is unavailable,
and Home Assistant connects again by itself. A decision added meanwhile fires
its event then. What was already waiting when Home Assistant starts doesn't.

## Examples

Flash a light when Upkeep needs you now:

```yaml
alias: Upkeep needs me
triggers:
  - trigger: state
    entity_id: binary_sensor.upkeep_needs_you_now
    to: "on"
actions:
  - action: light.turn_on
    target:
      entity_id: light.desk
    data:
      flash: short
```

Send a notification for a failure:

```yaml
alias: Upkeep failure
triggers:
  - trigger: state
    entity_id: event.upkeep_new_decision
    not_from: unavailable
conditions:
  - condition: template
    value_template: "{{ trigger.to_state.attributes.event_type == 'failure' }}"
actions:
  - action: notify.send_message
    target:
      entity_id: notify.phone
    data:
      message: Something failed in Upkeep.
mode: queued
```

The template and `mode: queued` are there as several decisions can come at once,
and each one has to be looked at by itself.

Ask Upkeep something every morning:

```yaml
alias: Ask Upkeep what's on
triggers:
  - trigger: time
    at: "08:00:00"
actions:
  - action: conversation.process
    data:
      agent_id: conversation.upkeep
      text: What needs me today?
    response_variable: upkeep
  - action: notify.send_message
    target:
      entity_id: notify.phone
    data:
      message: "{{ upkeep.response.speech.plain.speech }}"
```

## Limits

- You can't answer a decision from Home Assistant, only see that it's there.
  Titles and summaries stay in Upkeep.
- This gives Upkeep no control of your home. With **Prefer handling commands
  locally** on, Home Assistant handles its own commands before anything is sent.
- Only a speaker can announce a late reply. A typed chat's late reply is in
  Upkeep.
- A reply isn't announced if Home Assistant is off, or the speaker unavailable,
  until more than ten minutes after you asked. The reply is still in Upkeep.
- If Home Assistant restarts in the middle of an announcement, you may hear it
  twice.

## Troubleshooting

- **"Update Upkeep to get its sensors":** the server is too old to send them.
  Talking works meanwhile, and the sensors appear once it's updated.
- **"Upkeep didn't answer":** open the address from another device on the same
  network as Home Assistant. Home Assistant needs to trust its certificate.
- **The code isn't taken:** codes work once, for ten minutes. Make a new one, for
  Home Assistant.
- **Home Assistant asks you to sign in again:** its token was removed in Upkeep.
  Make a new code.
- **Anything else:** turn on debug logging on the integration's page, and attach
  its diagnostics to
  [an issue](https://github.com/timmo001/upkeep/issues). They hold counts and
  versions, and leave out the token, the address and your machines' names.

## Removing

Open **Settings > Devices & services > Upkeep**, and choose **Delete** in the
entry's menu. That also revokes Home Assistant's token in Upkeep. If the server
is off, the entry is still removed, and the token can be removed in Upkeep's
Settings. Then remove Upkeep in the Marketplace and restart Home Assistant.
