/** 为人工构造的成熟状态补齐对应的有效复习次数，保持最近一次评价时间一致。 */
module.exports = function seedReviewHistory(db, id, state) {
  const end = new Date(state.lastReviewAt).getTime();
  const insert = db.query(`INSERT INTO review_log
    (event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
    VALUES(?,?,?,3,'ts-fsrs/6.0.0:FSRS-6',?,?,'{}')`);
  let previous = { state: 0, reps: 0 };
  for (let reps = 1; reps <= state.reps; reps++) {
    const at = end - (state.reps - reps) * 86400000;
    const next = { ...state, reps, lastReviewAt: new Date(at) };
    insert.run('grade-' + id + '-' + reps, id, at, JSON.stringify(previous), JSON.stringify(next));
    previous = next;
  }
};
