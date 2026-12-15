import { isPracticeMessage, isSimulatedMessage } from '@unimsg/shared';
import type { UnifiedMessage } from '../../types';

const stop = new Set('请问 麻烦 收到 谢谢 请在 再次 大家 方便 今天 本次 我们 他们 这个 那个 已经 确认 一下 可以 这里 明天 之前 下午 上午 请把 需要 你好 相关 情况 已完 完成 任务 发送 回复 群聊 通知'.split(' '));
/** 不发起网络请求。只在当前账号已加载的其他平台来信中，按共同短语和编号排序。 */
const tokenizer = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh-CN', { granularity: 'word' }) : null;
function terms(text: string): Set<string> {
  const out = new Set<string>();
  const value = text.toLowerCase().slice(0, 1600);
  const words = tokenizer ? Array.from(tokenizer.segment(value), token => token.isWordLike ? token.segment : '')
    : value.match(/[\u3400-\u9fff]{2,}|[a-z][a-z0-9_-]{2,}/g) ?? [];
  for (const word of words) {
    if (word.length >= 2 && !stop.has(word) && !/^\d{1,3}$/.test(word)) out.add(word);
  }
  return out;
}

export function relatedMessages(target: UnifiedMessage, all: UnifiedMessage[], query: string) {
  if (target.desktop || target.importedExcerpt) return [];
  const simulated = isSimulatedMessage(target);
  const key = query.toLowerCase().trim();
  const scope = isPracticeMessage(target);
  const wanted = terms(target.body);
  return all.filter(m => m.platform !== target.platform && m.direction !== 'out'
      && !m.desktop && !m.importedExcerpt && Boolean(m.body?.trim()) && m.ownerId === target.ownerId
      && isSimulatedMessage(m) === simulated && isPracticeMessage(m) === scope)
    .map(m => {
      const body = m.body.trim();
      const common = [...terms(body)].filter(t => wanted.has(t));
      const found = (body + ' ' + (m.conversation?.title ?? '') + ' ' + m.sender.name).toLowerCase().includes(key);
      return { m, common, score: common.reduce((total, word) => total + (word.length > 2 ? 3 : 1), 0),
        match: key ? found : common.length > 0 };
    })
    .filter(row => row.match)
    .sort((a, b) => b.score - a.score || Date.parse(b.m.createdAt) - Date.parse(a.m.createdAt))
    .slice(0, 8);
}

export function insertReferences(text: string, suggestion: string | undefined, selected: string[]) {
  const keep = text.trim() === suggestion?.trim() ? '' : text.trimEnd();
  const parts = [...new Set(selected.map(t => t.trim()).filter(Boolean))].filter(t => !keep.includes(t));
  return [keep, ...parts].filter(Boolean).join('\n');
}

/** 只提示不同来源中出现的多个值，不代替用户判断哪一版为准。 */
export function compareReferences(rows: Pick<UnifiedMessage,'body'>[]) {
  const times = new Map<string, Set<number>>();
  const rooms = new Map<string, Set<number>>();
  const collect = (map:Map<string,Set<number>>, value:string, i:number) => {
    const indexes = map.get(value) ?? new Set<number>();
    indexes.add(i); map.set(value,indexes);
  };
  rows.forEach(({body},i)=>{
    const value = body.normalize('NFKC').toUpperCase();
    for (const match of value.matchAll(/(?:^|[^\d:])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])/g))
      collect(times,match[1].padStart(2,'0') + ':' + match[2],i);
    for (const match of value.matchAll(/(?:^|[^A-Z0-9])([A-Z]\d{3,4})(?![A-Z0-9])/g))
      collect(rooms,match[1],i);
  });
  const differences = (map: Map<string,Set<number>>) => {
    const rowsWithValues=new Set([...map.values()].flatMap(ids=>[...ids]));
    return rowsWithValues.size>1 && map.size>1 && [...map.values()].some(ids=>ids.size<rowsWithValues.size)
      ? [...map.keys()].slice(0,4).join('、') : '';
  };
  const t=differences(times), r=differences(rooms);
  return [t && '时间 '+t, r && '编号 '+r].filter(Boolean).join('，');
}
