-- E1: the shown history is read by id, not by time alone. When the server's clock was ahead and then corrected, the rows
-- written after the correction carry earlier times than the ones before it: of two changes the later id is what holds
-- (retention.js, inForce). The state at a time is then "the highest id among the rows before it": one seek backwards here
-- instead of reading and sorting the signal's whole history, which is never deleted.
CREATE INDEX ix_transition_shown_id ON state_transition (signal_id, id DESC) INCLUDE (at_utc, to_state, gray_kind, reason_code, value) WHERE kind = 'shown';
