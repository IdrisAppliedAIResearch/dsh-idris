/** Questions an agent asks the person, carried through the chat. */
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions';

/** One question as a chat message: the text to read and the replies to tap. */
export function questionMessage(items: readonly AskUserQuestionItem[]): { text: string; choices: string[] } {
  const text = items.map((item, index) => {
    const options = (item.options ?? []).map(option => `- **${option.label}**${option.description === undefined ? '' : `: ${option.description}`}`);
    const title = items.length > 1 ? `${index + 1}. ${item.question}` : item.question;
    return [title, item.detail, options.join('\n')].filter(Boolean).join('\n\n');
  }).join('\n\n');
  const [only] = items;
  return { text, choices: items.length === 1 && only?.multiSelect !== true ? (only?.options ?? []).map(option => option.label) : [] };
}

/** The person's reply as the harness wants it: the option they named, or their own words. */
export function answerFrom(items: readonly AskUserQuestionItem[], reply: string): AskUserQuestionAnswer {
  const text = reply.trim();
  const same = (label: string) => label.toLowerCase() === text.toLowerCase();
  return {
    answers: items.map(({ id, options = [] }, index) => {
      const chosen = items.length > 1 ? undefined : options.find(({ label }) => same(label)) ?? (/^\d$/.test(text) ? options[Number(text) - 1] : undefined);
      if (chosen !== undefined) return { id, selected: [chosen.label] };
      return { id, selected: [], custom: index === 0 ? text : 'See my answer to the first question.' };
    }),
  };
}
