import { TODO_TITLE_MAX, type TodoSuggestion } from './message';

/** 规则模式摘录命中关键词的原句，供用户核对。 */
export function suggestTodoByKeywords(body: string): TodoSuggestion | undefined {
  const sentence = body.split(/[\r\n。！？!?]+/).find((part) => /周报|待办|任务|提醒|截止|deadline/i.test(part));
  const evidence = sentence?.trim().slice(0, TODO_TITLE_MAX).trimEnd();
  return evidence ? { title: evidence, evidence } : undefined;
}
