function newGoalPages(token) {
  return { token, byId: new Map(), nextOffset: 0, loading: false };
}

function acceptGoalPage(state, offset, page) {
  if (!Array.isArray(page?.items) || (page.nextOffset !== null &&
      (!Number.isInteger(page.nextOffset) || page.nextOffset <= offset))) {
    throw new Error("目标分页响应无效");
  }
  for (const item of page.items) {
    if (typeof item.id !== "string") continue;
    const previous = state.byId.get(item.id);
    if (!previous || (item.revision || 0) >= (previous.revision || 0)) state.byId.set(item.id, item);
  }
  state.nextOffset = page.nextOffset;
  return Array.from(state.byId.values());
}

module.exports = { newGoalPages, acceptGoalPage };
