/**
 * Telling a fault on the machine from one in the repository, by what a command
 * printed: mise failing to install a tool, or GitHub refusing a request made
 * without a token. The line saying so is kept where output is cut short, and
 * a repository it stopped is tried again.
 */
const toolFault = /^.*mise ERROR Failed to install (?:tools?: )?(\S+?)@.*$/m;

const refusal =
  /^.*(?:\b403\b.*github\.com|github\.com.*\b403\b|API rate limit exceeded for).*$/m;

/** The line of some output that says the machine may have failed it. */
export const faultLine = (text: string) =>
  (toolFault.exec(text) ?? refusal.exec(text))?.[0].trim().slice(0, 300);

/** An excerpt of `text`, led by the line naming a fault when the cut lost it. */
export const withFault = (text: string, excerpt: string) => {
  const line = faultLine(text);

  return line === undefined || excerpt.includes(line)
    ? excerpt
    : `${line}\n${excerpt}`;
};

// `npm:prettier` and `prettier` are one tool to a config
const bare = (tool: string) => tool.slice(tool.lastIndexOf(":") + 1);

/**
 * Whether a failure was the machine's: mise couldn't install a tool the
 * repository doesn't list, or GitHub refused a request without a token.
 */
export const onMachine = (text: string, listed: ReadonlyArray<string>) => {
  const tool = toolFault.exec(text)?.[1];

  return tool === undefined
    ? refusal.test(text)
    : !listed.some((each) => bare(each) === bare(tool));
};
