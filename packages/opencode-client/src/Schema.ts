/**
 * The wire shapes of the subset of OpenCode's API the client uses. Decoding
 * is lenient: fields the client doesn't read are ignored, and a missing
 * required one is a refusal (`OpenCodeRejected`). Every answer is wrapped in
 * `{ data }`.
 */
import { Schema } from "effect";

export const ModelRef = Schema.Struct({
  id: Schema.String,
  providerID: Schema.String,
  variant: Schema.optionalKey(Schema.String),
});

export interface ModelRef extends Schema.Schema.Type<typeof ModelRef> {}

/** One permission rule; where several match, the last one wins. */
export const PermissionRule = Schema.Struct({
  action: Schema.String,
  resource: Schema.String,
  effect: Schema.String,
});

export interface PermissionRule extends Schema.Schema.Type<
  typeof PermissionRule
> {}

/** A session as OpenCode keeps it. */
export const SessionInfo = Schema.Struct({
  id: Schema.String,
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  parentID: Schema.optionalKey(Schema.NullOr(Schema.String)),
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(ModelRef)),
  location: Schema.Struct({ directory: Schema.String }),
  time: Schema.Struct({
    created: Schema.Finite,
    updated: Schema.optionalKey(Schema.Finite),
    busy: Schema.optionalKey(Schema.Finite),
    archived: Schema.optionalKey(Schema.Finite),
  }),
  metadata: Schema.optionalKey(Schema.NullOr(Schema.Json)),
  /** The session's own permission rules, read after its agent's. */
  permissions: Schema.optionalKey(Schema.NullOr(Schema.Array(PermissionRule))),
});

export interface SessionInfo extends Schema.Schema.Type<typeof SessionInfo> {}

export const One = Schema.Struct({ data: SessionInfo });

/** One page of sessions, with the cursor for the next. */
export const Page = Schema.Struct({
  data: Schema.Array(SessionInfo),
  cursor: Schema.optionalKey(
    Schema.Struct({
      next: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});

/** A session as OpenCode exports it, whole, so an import makes the same conversation. */
export const Transcript = Schema.Struct({
  info: Schema.Record(Schema.String, Schema.Json),
  messages: Schema.Array(Schema.Json),
});

export interface Transcript extends Schema.Schema.Type<typeof Transcript> {}

export const Exported = Schema.Struct({ data: Transcript });

export const Active = Schema.Struct({
  data: Schema.Record(Schema.String, Schema.Json),
});

/** The commands running in one folder; `sessionID` names the session that started one. */
export const Shells = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      // The rest says which group it runs in, and what it is
      command: Schema.optionalKey(Schema.String),
      file: Schema.optionalKey(Schema.String),
      pid: Schema.optionalKey(Schema.Number),
      time: Schema.optionalKey(
        Schema.Struct({ started: Schema.optionalKey(Schema.Number) }),
      ),
      metadata: Schema.Struct({
        sessionID: Schema.optionalKey(Schema.String),
        /** Started to outlive its agent. */
        persistent: Schema.optionalKey(Schema.Boolean),
      }),
    }),
  ),
});

/** The folders OpenCode has loaded, from a debug endpoint an update may change. */
export const Locations = Schema.Array(
  Schema.Struct({ directory: Schema.String }),
);

/** One message of a session's transcript, of any type OpenCode keeps. */
export const MessageInfo = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  time: Schema.Struct({
    created: Schema.Finite,
    completed: Schema.optionalKey(Schema.Finite),
  }),
  /** A user's, synthetic or system message's own text. */
  text: Schema.optionalKey(Schema.String),
  /** An assistant message's text, reasoning and tool parts. */
  content: Schema.optionalKey(Schema.Array(Schema.Json)),
  /** The model that wrote an assistant message. */
  model: Schema.optionalKey(
    Schema.Struct({ id: Schema.String, providerID: Schema.String }),
  ),
  /** What an assistant message's step counted; read by whoever needs it, so an odd one fails nothing. */
  tokens: Schema.optionalKey(Schema.Json),
  /** A compaction's: `running`, `completed` or `failed`. */
  status: Schema.optionalKey(Schema.Json),
  /** What an assistant message's turn failed with; `aborted` for one someone stopped. */
  error: Schema.optionalKey(
    Schema.Struct({ type: Schema.String, message: Schema.String }),
  ),
  /** What a user message attached: `data` is the file's bytes in base64 when OpenCode keeps them inline, `source` where they came from, and `mention` where its `[Image N]` stands in the text. */
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.optionalKey(Schema.NullOr(Schema.String)),
        mime: Schema.optionalKey(Schema.NullOr(Schema.String)),
        data: Schema.optionalKey(Schema.NullOr(Schema.String)),
        source: Schema.optionalKey(
          Schema.NullOr(
            Schema.Struct({ uri: Schema.optionalKey(Schema.String) }),
          ),
        ),
        mention: Schema.optionalKey(
          Schema.NullOr(
            Schema.Struct({
              start: Schema.Finite,
              end: Schema.Finite,
              text: Schema.String,
            }),
          ),
        ),
      }),
    ),
  ),
  /** The skills a user message was sent with; OpenCode keeps their text too, which nothing here reads. */
  skills: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  ),
});

export interface MessageInfo extends Schema.Schema.Type<typeof MessageInfo> {}

export const Messages = Schema.Struct({
  data: Schema.Array(MessageInfo),
  cursor: Schema.optionalKey(
    Schema.Struct({
      next: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});

export const PermissionRequest = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
  action: Schema.String,
  resources: Schema.Array(Schema.String),
  message: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The patterns an "always" answer saves. */
  save: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  /** What the tool added for the prompt, such as an edit's diff. */
  metadata: Schema.optionalKey(
    Schema.NullOr(Schema.Record(Schema.String, Schema.Json)),
  ),
  /** The tool call that raised it: the message it's in and the part's id. */
  source: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        type: Schema.String,
        messageID: Schema.optionalKey(Schema.String),
        id: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

export interface PermissionRequest extends Schema.Schema.Type<
  typeof PermissionRequest
> {}

export const Message = Schema.Struct({ data: MessageInfo });

export const Permissions = Schema.Struct({
  data: Schema.Array(PermissionRequest),
});

/** An open question an agent asked: only that it waits, and what it's titled. */
export const FormInfo = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
});

export interface FormInfo extends Schema.Schema.Type<typeof FormInfo> {}

export const Forms = Schema.Struct({ data: Schema.Array(FormInfo) });

/** One model the service serves, with what a picker shows of it. */
export const ModelEntry = Schema.Struct({
  providerID: Schema.String,
  modelID: Schema.String,
  /** What a session and its messages name it by, which can differ from `modelID`. */
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  enabled: Schema.optionalKey(Schema.Boolean),
  status: Schema.optionalKey(Schema.String),
  variants: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String })),
  ),
  /** Token limits: the context window, and the input and output caps when it sets them. */
  limit: Schema.optionalKey(
    Schema.Struct({
      context: Schema.Finite,
      input: Schema.optionalKey(Schema.Finite),
      output: Schema.optionalKey(Schema.Finite),
    }),
  ),
});

export interface ModelEntry extends Schema.Schema.Type<typeof ModelEntry> {}

export const Models = Schema.Struct({ data: Schema.Array(ModelEntry) });

/** The providers the service knows, for their names. */
export const Providers = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optionalKey(Schema.String),
    }),
  ),
});

const described = {
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
};

/** The slash commands a folder's OpenCode registers, MCP prompts among them as `<server>:<prompt>`. */
export const Commands = Schema.Struct({
  data: Schema.Array(Schema.Struct({ name: Schema.String, ...described })),
});

export interface Commands extends Schema.Schema.Type<typeof Commands> {}

/** What a folder's config is read from, in the order applied: documents, and folders of files such as commands. */
export const Config = Schema.Array(
  Schema.Struct({
    type: Schema.String,
    path: Schema.optionalKey(Schema.String),
    info: Schema.optionalKey(
      Schema.Struct({
        commands: Schema.optionalKey(
          Schema.Record(
            Schema.String,
            Schema.Struct({ template: Schema.String }),
          ),
        ),
      }),
    ),
  }),
);

export type Config = typeof Config.Type;

export type Shells = typeof Shells.Type;

/** The skills a folder's OpenCode discovers, the ones an agent may not use among them. */
export const Skills = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String, ...described }),
  ),
});

export interface Skills extends Schema.Schema.Type<typeof Skills> {}

/** A folder's agents, the default one first. */
export const Agents = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optionalKey(Schema.String),
      mode: Schema.Literals(["primary", "subagent", "all"]),
      hidden: Schema.optionalKey(Schema.Boolean),
      permissions: Schema.optionalKey(Schema.Array(PermissionRule)),
      ...described,
    }),
  ),
});

export interface Agents extends Schema.Schema.Type<typeof Agents> {}

/** The folders outside a location that its agents can be pointed at. */
export const References = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      path: Schema.String,
      hidden: Schema.optionalKey(Schema.Boolean),
      ...described,
    }),
  ),
});

export interface References extends Schema.Schema.Type<typeof References> {}

/** How a notice from Upkeep to a session is labelled, as against the person's own message. */
export const noticeLabel = "Stopped by Upkeep";

/** What waits in a session's inbox, not yet delivered to its agent. */
export const Inbox = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      type: Schema.String,
      time: Schema.optionalKey(Schema.Struct({ created: Schema.Finite })),
      payload: Schema.optionalKey(
        Schema.Struct({
          text: Schema.optionalKey(Schema.String),
          description: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
});

/** One event off the service's stream. */
export const Event = Schema.Struct({
  type: Schema.String,
  data: Schema.optionalKey(Schema.Json),
  /** The folder it happened in, on an event of a location. */
  location: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ directory: Schema.String })),
  ),
});

export interface Event extends Schema.Schema.Type<typeof Event> {}
