const KINDS = [['success', '成功响应'], ['rejected', '拒绝或校验结束'], ['waiting', '等待后续处理'], ['exception', '异常或错误响应'], ['returned', '函数返回'], ['unknown', '结果类别未确定']];

export function businessOutcomes(step, { el, button, badge, itemView, viewCode, scopeLabel, limit, more, processView = () => null }) {
  const business = step.business;
  if (!business?.paths) return el('p', { class: 'section-note' }, '这份历史报告没有结果分支记录，重新分析后可阅读。');
  const items = new Map(business.items.map(item => [item.id, item]));
  return el('section', { class: 'business-outcomes', 'aria-label': '业务结果分支' },
    el('h3', {}, '这一步可能得到什么结果'),
    el('p', { class: 'section-note' }, '按代码中的返回、拒绝、等待和异常阅读。各分支保留自己的条件；不同函数的结果可能同时出现，不代表整个业务已经完成。'),
    (step.truncated || business.pathCoverage?.truncated) && el('div', { class: 'notice-box' }, '结果分支或作用依据仅部分展开；未列出的结果仍需核对，不能判断为不存在。'),
    !business.paths.length && el('p', { class: 'section-note' }, '此步骤未识别到明确的结果分支。字段更新、写入或关闭界面本身不作为业务成功结论。'),
    KINDS.map(([kind, label]) => {
      const paths = business.paths.filter(path => path.outcome === kind), key = `outcomes-${step.id}-${kind}`;
      if (!paths.length) return null;
      return el(kind === 'returned' ? 'details' : 'section', { class: 'outcome-group', ...(kind === 'returned' ? { 'data-disclosure': key } : {}) }, el(kind === 'returned' ? 'summary' : 'h4', {}, label, badge(`${paths.length} 项`)),
        paths.slice(0, limit(key, 3)).map(path => {
          const terminal = items.get(path.terminalItemId);
          return el('article', { class: `business-action outcome-${kind}` },
            el('div', { class: 'business-action-title' }, el('strong', {}, path.label), path.resolution === 'candidate' && badge('经候选端点', 'warning')),
            path.scopeNodeId && el('p', { class: 'section-note' }, `所在函数：${scopeLabel(path.scopeNodeId)}`),
            el('div', { class: 'outcome-conditions' }, el('strong', {}, '成立条件'), path.conditions.length ? path.conditions.map(condition => el('div', {}, condition)) : el('div', {}, '当前展开未记录额外分支条件；仍需入口可达。')),
            terminal?.detail && el('div', { class: 'business-detail' }, terminal.detail),
            terminal?.values?.length > 0 && el('details', {}, el('summary', {}, '返回字段'), terminal.values.map(value => el('div', { class: 'business-value' }, el('span', {}, value.field), el('code', {}, value.value)))),
            el('p', { class: 'section-note' }, path.detail),
            button('查看此结果的代码 →', () => viewCode(path.nodeIds[0]), 'button text'),
            processView(path),
            path.itemIds.length > 0 && el('details', { 'data-disclosure': path.id }, el('summary', {}, `此结果前关联的作用 · ${path.itemIds.length} 项`),
              el('p', { class: 'section-note' }, '列出同次调用及子调用中，条件被此结果包含的先前作用；其他条件作用仍在完整步骤中。'),
              path.itemIds.map(id => items.get(id)).filter(Boolean).map(itemView)),
            path.truncated && el('p', { class: 'section-note' }, '此结果的作用依据达到展开上限。'));
        }), more(key, paths.length, 3, '项结果分支'));
    }));
}
