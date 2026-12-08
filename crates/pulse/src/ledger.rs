use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio_postgres::{Client, NoTls};

use crate::error::Result;
use crate::schema::SchemaName;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct LedgerEntry {
    pub id: i64,
    pub project: String,
    pub scope: String,
    pub title: String,
    pub rationale: String,
    pub status: String,
    pub author_run_id: Option<String>,
    pub supersedes_id: Option<i64>,
    pub created_at: DateTime<Utc>,
    pub decided_at: Option<DateTime<Utc>>,
}

pub struct LedgerStore {
    client: Client,
    schema: SchemaName,
}

impl LedgerStore {
    pub async fn connect(dsn: &str, schema: SchemaName) -> Result<Self> {
        let (client, conn) = tokio_postgres::connect(dsn, NoTls).await?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let s = schema.as_str();
        client
            .batch_execute(&format!(
                r#"
                CREATE SCHEMA IF NOT EXISTS "{s}";
                CREATE TABLE IF NOT EXISTS "{s}".entries (
                    id BIGSERIAL PRIMARY KEY,
                    project TEXT NOT NULL,
                    scope TEXT NOT NULL,
                    title TEXT NOT NULL,
                    rationale TEXT NOT NULL,
                    status TEXT NOT NULL CHECK (status IN ('proposed', 'accepted', 'superseded')),
                    author_run_id TEXT,
                    supersedes_id BIGINT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    decided_at TIMESTAMPTZ
                );
                CREATE INDEX IF NOT EXISTS entries_project_status_idx ON "{s}".entries (project, status, id);
                "#
            ))
            .await?;
        Ok(Self { client, schema })
    }

    pub async fn propose(
        &self,
        project: &str,
        scope: &str,
        title: &str,
        rationale: &str,
        author_run_id: Option<&str>,
    ) -> Result<i64> {
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            INSERT INTO "{s}".entries (project, scope, title, rationale, status, author_run_id)
            VALUES ($1, $2, $3, $4, 'proposed', $5)
            RETURNING id
            "#
        );
        let row = self
            .client
            .query_one(
                &sql,
                &[&project, &scope, &title, &rationale, &author_run_id],
            )
            .await?;
        Ok(row.get(0))
    }

    pub async fn accept(&self, id: i64) -> Result<()> {
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            UPDATE "{s}".entries
            SET status = 'accepted', decided_at = NOW()
            WHERE id = $1 AND status = 'proposed'
            "#
        );
        self.client.execute(&sql, &[&id]).await?;
        Ok(())
    }

    /// Returns strictly accepted entries; proposed entries remain invisible until accepted.
    pub async fn list_accepted(&self, project: &str) -> Result<Vec<LedgerEntry>> {
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            SELECT id, project, scope, title, rationale, status, author_run_id, supersedes_id, created_at, decided_at
            FROM "{s}".entries
            WHERE project = $1 AND status = 'accepted'
            ORDER BY id ASC
            "#
        );
        let rows = self.client.query(&sql, &[&project]).await?;
        Ok(rows
            .into_iter()
            .map(|r| LedgerEntry {
                id: r.get(0),
                project: r.get(1),
                scope: r.get(2),
                title: r.get(3),
                rationale: r.get(4),
                status: r.get(5),
                author_run_id: r.get(6),
                supersedes_id: r.get(7),
                created_at: r.get(8),
                decided_at: r.get(9),
            })
            .collect())
    }

    pub async fn render_decisions_md(&self, project: &str) -> Result<String> {
        let entries = self.list_accepted(project).await?;
        let mut md = format!("# Decisions ({project})\n\n");
        if entries.is_empty() {
            md.push_str("_No accepted decisions yet._\n");
            return Ok(md);
        }
        for e in entries {
            md.push_str(&format!(
                "## L{}: {} [{}]\n\n{}\n\n",
                e.id, e.title, e.scope, e.rationale
            ));
        }
        Ok(md)
    }
}
