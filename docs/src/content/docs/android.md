---
title: The Android app
description: Install the Android app, give it Upkeep's address, pair it with a code, and get pushes that open the right page.
---

The Android app is Upkeep's dashboard in a shell of its own, with pushes. It
opens the same [one page](/dashboard) as the browser, at the address you give
it. A permission can be
[allowed once or denied from its notification](#answering-from-a-notification);
everything else is answered in the dashboard the notification opens.

Build and install it with `mise run android:build` and `mise run android:install`,
which build the debug APK and put it on a running emulator or phone.

A stable release has a signed APK, also added to the F-Droid repository, only
when the app changed since the last one published there. A release that leaves
the app alone has no APK.

## The address

The first time it opens, the app shows an address page. Type Upkeep's address,
such as `upkeep.example.com`. A missing `https://` is added and only `http` and
`https` addresses are taken. A path is kept, so a server served under one, behind
a proxy, works.

Whatever signs in before Upkeep, such as an identity provider with a password
manager, one-time codes or a passkey, stays in the app as it does in a browser.
A passkey works where the site lists the app in its `assetlinks.json`.

Android 17 asks before an app reaches a device on the home network. When the
address is on a private network (a `10.`, `172.16.` to `172.31.` or `192.168.`
address, an `.local` name or a name with no dots), the app asks you to allow
that first, and says so if you haven't.

When the address can't be reached, the app comes back to the address page and
says so.

## Pairing

A phone has its own token, from a pairing code:

1. In the dashboard, open **Settings**, then **Tokens and pairing**, choose the
   `dashboard` scope, or `light` for someone who gets
   [Just ask alone](/dashboard#just-ask), and press **Start pairing**. Settings shows
   a QR code and the code as text, with a button to copy its link. A code lasts
   10 minutes and works once.
2. In the app, scan the QR code, or type the address and enter the code.

The app redeems the code at the server's `api/pairing/complete`, relative to the
address, so a server under a path works. The server answers the new token's
record and its secret once, the app keeps it and opens Upkeep with it. The
phone's name is the token's name, and shows in the dashboard's list of tokens.
A token, and the pushes it signed up for, belong to the server they came from.

## Sharing

The app is in other apps' share menus, for text, links, pictures and files.
What's shared lands unsent in a box: the dashboard
[asks which coordinator](/dashboard#sharing-to-the-dashboard) it's for, and a
light user's [Just ask](/dashboard#just-ask) puts it in its own. Before the
phone is paired, the app says to pair it first and share again. When Upkeep
can't be reached, what was shared isn't kept, and the app says to share it again.

## Voice

On a phone with a speech app, [the composer](/dashboard#the-composer) has a
button that opens the phone's speech prompt. The speech app does the listening,
so Upkeep asks for no microphone permission.

## Home screen shortcuts

A long press on the app's icon has shortcuts to the chat, Decisions, Work and
Automations. To put one coordinator on the home screen, open its ⋮ (on its row
in the left column, or at the top of its chat) and pick **Add to home screen**.
The launcher asks you to confirm, and the shortcut opens that coordinator's
chat. If your launcher can't pin shortcuts, or the app is too old to ask it,
Upkeep says it couldn't add it. Renaming the coordinator doesn't rename a
shortcut you've already pinned.

## Pushes

The app gets pushes through UnifiedPush, with an embedded FCM distributor for a
phone that has none of its own. After pairing it subscribes with the server's
Notifier, using the paired token, and sends the subscription again each time
the app opens, in case Android renewed the push address while it was closed.
A repeat keeps the subscription.

A push carries a title, text and a link, and a permission's also its **Allow
once** and **Deny** buttons. Each push shows as a notification or a
Live Update, which shows the push's own text, and times out when the server says
it expires. One that arrives already expired takes its notification away
instead. Notifications are grouped as **Upkeep**, and running work as
**Running work**.

### Answering from a notification

**Allow once** and **Deny** on a permission's notification answer it without
opening the app, even when the app is closed. The app sends the answer with its
paired token, so it's recorded as yours from that phone, as an answer in the
dashboard is. The notification goes once the server has it, or when the
permission was already answered or closed elsewhere. When the answer can't be
sent, such as with no connection or once you've signed out, the notification
comes back saying **Couldn't send**, without the buttons, and a tap opens
Decisions.

### Links

The links the server sends are relative to the app's address, such as `./` or
`./?sheet=decisions`, so the app resolves them against the address it holds. A
tap, and each button, opens the one page, with a sheet over it when the link
names one. That's why the same server works at an address or under a path.
