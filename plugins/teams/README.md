# Microsoft Teams

OpenTabs plugin for Microsoft Teams — gives AI agents access to Microsoft Teams through your authenticated browser session.

## Install

```bash
opentabs plugin install teams
```

Or install globally via npm:

```bash
npm install -g @opentabs-dev/opentabs-plugin-teams
```

## Setup

1. Open [teams.live.com](https://teams.live.com/v2/) in Chrome and log in
2. Open the OpenTabs side panel — the Microsoft Teams plugin should appear as **ready**

## Tools (18)

### Chats (4)

| Tool | Description | Type |
|---|---|---|
| `list_conversations` | List recent chats | Read |
| `get_conversation_details` | Get chat details and members | Read |
| `create_chat` | Start a one-on-one or group chat | Write |
| `set_channel_topic` | Set a chat topic | Write |

### Channels (1)

| Tool | Description | Type |
|---|---|---|
| `list_channels` | List your teams and channels (enterprise only) | Read |

### Messages (7)

| Tool | Description | Type |
|---|---|---|
| `send_message` | Send a message to a chat | Write |
| `read_messages` | Read messages from a chat | Read |
| `download_image` | Save a chat image at full resolution to a path | Read |
| `download_transcript` | Save a shared meeting recap's transcript to a path (enterprise only) | Read |
| `search_messages` | Search all chats and channels for messages (enterprise only) | Read |
| `edit_message` | Edit a chat message | Write |
| `delete_message` | Delete a chat message | Write |

### Members (2)

| Tool | Description | Type |
|---|---|---|
| `add_member` | Add people to a group chat | Write |
| `remove_member` | Remove a person from a group chat | Write |

### Calendar (1)

| Tool | Description | Type |
|---|---|---|
| `get_calendar_view` | List calendar events and Teams meetings in a range, with join URL, dial-in and the meeting chat ID (enterprise only) | Read |

### People (3)

| Tool | Description | Type |
|---|---|---|
| `find_people` | Look up people by name or email | Read |
| `get_current_user` | Get current user info | Read |
| `diagnose` | Read-only connectivity and auth check: page origin, captured auth token sources (presence, expiry, audience host and a 4-hex fingerprint — never the token), and one un-retried probe each of the authsvc token exchange, the chat service, Substrate search and the middle tier (calendar), plus whether MSAL stores its cache encrypted | Read |

## How It Works

This plugin runs inside your Microsoft Teams tab through the [OpenTabs](https://opentabs.dev) Chrome extension. It uses your existing browser session — no API tokens or OAuth apps required. All operations happen as you, with your permissions.

## License

MIT
