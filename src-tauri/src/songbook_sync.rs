use crate::{
    library::{to_sqlite_err, write_songs},
    state::DB,
    types::SongMetadata,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

pub fn uuid() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).map_err(|_| "곡 ID 생성 실패")?;
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    let h = format!("{:032x}", u128::from_be_bytes(bytes));
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    ))
}

pub fn init(db: &mut Connection) -> Result<(), String> {
    let tx = db.transaction().map_err(to_sqlite_err)?;
    for (name, sql) in [
        (
            "local_uuid",
            "ALTER TABLE Tracks ADD COLUMN local_uuid TEXT",
        ),
        (
            "local_version",
            "ALTER TABLE Tracks ADD COLUMN local_version INTEGER NOT NULL DEFAULT 1",
        ),
    ] {
        if !tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('Tracks') WHERE name=?)",
                [name],
                |r| r.get::<_, bool>(0),
            )
            .map_err(to_sqlite_err)?
        {
            tx.execute(sql, []).map_err(to_sqlite_err)?;
        }
    }
    let ids = tx
        .prepare("SELECT id FROM Tracks WHERE local_uuid IS NULL OR local_uuid=''")
        .map_err(to_sqlite_err)?
        .query_map([], |r| r.get::<_, i64>(0))
        .map_err(to_sqlite_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(to_sqlite_err)?;
    for id in ids {
        tx.execute(
            "UPDATE Tracks SET local_uuid=? WHERE id=?",
            params![uuid()?, id],
        )
        .map_err(to_sqlite_err)?;
    }
    tx.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS tracks_uuid ON Tracks(local_uuid);
        CREATE TABLE IF NOT EXISTS SongbookSyncMap (
          channel_id TEXT NOT NULL, local_uuid TEXT NOT NULL, remote_song_id TEXT,
          remote_revision INTEGER, base_snapshot TEXT, sync_status TEXT NOT NULL,
          last_synced_at INTEGER, last_error TEXT,
          PRIMARY KEY(channel_id, local_uuid), UNIQUE(channel_id,remote_song_id));
        CREATE TABLE IF NOT EXISTS SongbookDeletions (
          channel_id TEXT NOT NULL, local_uuid TEXT NOT NULL,
          PRIMARY KEY(channel_id,local_uuid));
    ",
    )
    .map_err(to_sqlite_err)?;
    tx.commit().map_err(to_sqlite_err)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    local_uuid: String,
    remote_song_id: Option<String>,
    remote_revision: Option<i64>,
    base_snapshot: Option<String>,
    sync_status: String,
    last_error: Option<String>,
    deleted: bool,
}

fn valid(id: &str) -> bool {
    (1..=160).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}

#[tauri::command]
pub fn songbook_links(channel_id: String) -> Result<Vec<Link>, String> {
    if !valid(&channel_id) {
        return Err("잘못된 채널".into());
    }
    let db = DB.lock();
    let mut stmt = db.prepare("SELECT m.local_uuid,m.remote_song_id,m.remote_revision,m.base_snapshot,m.sync_status,m.last_error,d.local_uuid IS NOT NULL
        FROM SongbookSyncMap m LEFT JOIN SongbookDeletions d USING(channel_id,local_uuid) WHERE m.channel_id=?").map_err(to_sqlite_err)?;
    let rows = stmt
        .query_map([channel_id], |r| {
            Ok(Link {
                local_uuid: r.get(0)?,
                remote_song_id: r.get(1)?,
                remote_revision: r.get(2)?,
                base_snapshot: r.get(3)?,
                sync_status: r.get(4)?,
                last_error: r.get(5)?,
                deleted: r.get(6)?,
            })
        })
        .map_err(to_sqlite_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(to_sqlite_err)
}

// Save one confirmed remote result and the matching local edit in the same transaction.
#[tauri::command]
pub fn songbook_commit(
    channel_id: String,
    link: Link,
    song: Option<SongMetadata>,
    expected_version: Option<i64>,
) -> Result<(), String> {
    if !valid(&channel_id)
        || !valid(&link.local_uuid)
        || link.remote_song_id.as_deref().is_some_and(|s| !valid(s))
        || link
            .base_snapshot
            .as_ref()
            .is_some_and(|s| s.len() > 2_000_000)
        || !matches!(
            link.sync_status.as_str(),
            "ok" | "hidden" | "pending" | "failed" | "conflict" | "detached"
        )
        || link.last_error.as_ref().is_some_and(|s| s.len() > 256)
    {
        return Err("잘못된 동기화 입력".into());
    }
    let mut db = DB.lock();
    let tx = db.transaction().map_err(to_sqlite_err)?;
    let version: Option<i64> = tx
        .query_row(
            "SELECT local_version FROM Tracks WHERE local_uuid=?",
            [&link.local_uuid],
            |r| r.get(0),
        )
        .optional()
        .map_err(to_sqlite_err)?;
    if version != expected_version {
        return Err("LOCAL_CHANGED".into());
    }
    if let Some(s) = song {
        crate::ipc_validate::validate_path_string(&s.path).map_err(|e| e.to_string())?;
        if s.local_uuid.as_ref() != Some(&link.local_uuid) || s.title.trim().is_empty() {
            return Err("잘못된 곡".into());
        }
        write_songs(&tx, vec![s])?;
    }
    // A re-added song can take over a tombstone, but never another live song.
    if link.sync_status == "ok" {
        tx.execute(
            "DELETE FROM SongbookSyncMap WHERE channel_id=? AND remote_song_id=? AND local_uuid<>?
            AND NOT EXISTS (SELECT 1 FROM Tracks WHERE local_uuid=SongbookSyncMap.local_uuid)",
            params![channel_id, link.remote_song_id, link.local_uuid],
        )
        .map_err(to_sqlite_err)?;
        tx.execute("DELETE FROM SongbookDeletions WHERE channel_id=? AND NOT EXISTS (
            SELECT 1 FROM SongbookSyncMap m WHERE m.local_uuid=SongbookDeletions.local_uuid AND m.channel_id=SongbookDeletions.channel_id)",
            [&channel_id]).map_err(to_sqlite_err)?;
    }
    tx.execute("INSERT INTO SongbookSyncMap(channel_id,local_uuid,remote_song_id,remote_revision,base_snapshot,sync_status,last_error,last_synced_at)
        VALUES(?,?,?,?,?,?,?,CASE WHEN ? IN ('ok','hidden') THEN unixepoch() END)
        ON CONFLICT(channel_id,local_uuid) DO UPDATE SET remote_song_id=excluded.remote_song_id,remote_revision=excluded.remote_revision,
        base_snapshot=excluded.base_snapshot,sync_status=excluded.sync_status,last_error=excluded.last_error,
        last_synced_at=coalesce(excluded.last_synced_at,SongbookSyncMap.last_synced_at)",
        params![channel_id,link.local_uuid,link.remote_song_id,link.remote_revision,link.base_snapshot,link.sync_status,link.last_error,link.sync_status]).map_err(to_sqlite_err)?;
    if !link.deleted {
        tx.execute(
            "DELETE FROM SongbookDeletions WHERE channel_id=? AND local_uuid=?",
            params![channel_id, link.local_uuid],
        )
        .map_err(to_sqlite_err)?;
    }
    tx.commit().map_err(to_sqlite_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repeated_save_and_url_promotion_keep_identity() {
        let mut db = Connection::open_in_memory().unwrap();
        let temp = std::env::temp_dir().join(uuid().unwrap());
        crate::state::init_db(&mut db, &temp);
        init(&mut db).unwrap();
        let id = uuid().unwrap();
        for path in [
            "songbook:song:123",
            "songbook:song:123",
            "https://youtu.be/abc123xyz01",
        ] {
            let song: SongMetadata = serde_json::from_value(serde_json::json!({
                "localUuid":id, "title":"Song", "path":path, "source":"songbook",
                "duration":"0:00","thumbnail":"","tags":["a","b"],"categories":["c","d"]
            }))
            .unwrap();
            let tx = db.transaction().unwrap();
            write_songs(&tx, vec![song]).unwrap();
            tx.commit().unwrap();
        }
        let result = db
            .query_row(
                "SELECT count(*),min(id),min(local_uuid),min(path) FROM Tracks",
                [],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(result, (1, 1, id, "https://youtu.be/abc123xyz01".into()));
        for table in ["Track_Tag_Map", "Track_Category_Map"] {
            assert_eq!(
                db.query_row(
                    &format!("SELECT count(*) FROM {table} WHERE track_id=1"),
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                2
            );
        }
    }

    #[test]
    fn migration_is_repeatable() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE Tracks(id INTEGER PRIMARY KEY); INSERT INTO Tracks VALUES(1),(2);",
        )
        .unwrap();
        init(&mut db).unwrap();
        let first: String = db
            .query_row("SELECT local_uuid FROM Tracks WHERE id=1", [], |r| r.get(0))
            .unwrap();
        init(&mut db).unwrap();
        let second: String = db
            .query_row("SELECT local_uuid FROM Tracks WHERE id=1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(first, second);
        assert_eq!(first.len(), 36);
    }
}
