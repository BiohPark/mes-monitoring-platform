'use strict';
// Preset boards (inserted only when the UID is missing) and SQL DMV queries for DB-server OS numbers.

const BOARDS = [
  { uid: 't1-summary', kind: 'board', title: 'Summary', definition: { columns: 12, widgets: [
    { id: 'tiles', kind: 'category_tiles', w: 12 },
    { id: 'red', kind: 'red_list', w: 6 },
    { id: 'gray', kind: 'unknown_gray_list', w: 6 },
    { id: 'platform', kind: 'platform_status', w: 12 },
  ] } },
  { uid: 'wall-rotate', kind: 'rotation', title: 'Wall', definition: { boards: ['t1-summary'], interval_s: 30, kiosk: true } },
];

// Needs VIEW SERVER STATE for the read-only login. Each query is a plain SELECT (passes the statement guard).
const DMV = {
  os_memory: {
    query: 'SELECT total_physical_memory_kb / 1024 AS mem_total_mb, available_physical_memory_kb / 1024 AS mem_avail_mb, CAST(100.0 - 100.0 * available_physical_memory_kb / NULLIF(total_physical_memory_kb, 0) AS float) AS mem_used_pct FROM sys.dm_os_sys_memory',
    values: { mem_used_pct: 'mem_used_pct', mem_avail_mb: 'mem_avail_mb' },
  },
  os_disk: {
    query: 'SELECT CAST(MAX(100.0 - 100.0 * vs.available_bytes / NULLIF(vs.total_bytes, 0)) AS float) AS disk_used_pct_max, CAST(MIN(vs.available_bytes) / 1048576 AS float) AS disk_free_mb_min FROM sys.master_files AS mf CROSS APPLY sys.dm_os_volume_stats(mf.database_id, mf.file_id) AS vs',
    values: { disk_used_pct_max: 'disk_used_pct_max', disk_free_mb_min: 'disk_free_mb_min' },
  },
  os_cpu: {
    query: "WITH rb AS (SELECT TOP (1) CONVERT(xml, record) AS x FROM sys.dm_os_ring_buffers WHERE ring_buffer_type = N'RING_BUFFER_SCHEDULER_MONITOR' AND record LIKE N'%<SystemHealth>%' ORDER BY [timestamp] DESC) SELECT CAST(100 - x.value('(//SystemHealth/SystemIdle)[1]', 'int') AS float) AS cpu_used_pct, CAST(x.value('(//SystemHealth/ProcessUtilization)[1]', 'int') AS float) AS cpu_sql_pct FROM rb",
    values: { cpu_used_pct: 'cpu_used_pct', cpu_sql_pct: 'cpu_sql_pct' },
  },
  db_health: {
    query: "SELECT CAST(COUNT(*) AS float) AS user_sessions, CAST((SELECT COUNT(*) FROM sys.databases WHERE state_desc <> N'ONLINE') AS float) AS dbs_not_online FROM sys.dm_exec_sessions WHERE is_user_process = 1",
    values: { user_sessions: 'user_sessions', dbs_not_online: 'dbs_not_online' },
  },
};

module.exports = { BOARDS, DMV };
