CREATE TABLE IF NOT EXISTS h3_motion_sop_runs(project_id TEXT NOT NULL,run_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,state_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS h3_motion_sop_commands(project_id TEXT NOT NULL,command_key TEXT NOT NULL,request_hash TEXT NOT NULL,result_json TEXT NOT NULL,PRIMARY KEY(project_id,command_key));
CREATE TABLE IF NOT EXISTS h3_motion_sop_events(event_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,run_id TEXT NOT NULL,revision INTEGER NOT NULL,event_json TEXT NOT NULL,UNIQUE(project_id,run_id,revision));
