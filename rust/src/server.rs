use crate::{
    db::Lake,
    engine::{self, Contract},
};
use anyhow::{Context, Result, bail};
use rmcp::{
    ServerHandler, ServiceExt,
    model::*,
    service::{RequestContext, RoleServer},
};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;

#[derive(Clone)]
pub struct App {
    lake: Arc<Lake>,
    contract: Arc<Contract>,
    admission: Arc<Semaphore>,
    execution: Arc<Semaphore>,
}

struct Interrupt(Option<duckdb_neo::connection::InterruptHandle>);
impl Drop for Interrupt {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take()
            && let Err(e) = handle.interrupt()
        {
            eprintln!("DuckDB interrupt failed: {e}");
        }
    }
}

impl App {
    pub fn new(lake: Lake, contract: Contract) -> Self {
        Self {
            lake: Arc::new(lake),
            contract: Arc::new(contract),
            admission: Arc::new(Semaphore::new(18)),
            execution: Arc::new(Semaphore::new(2)),
        }
    }

    pub async fn execute(&self, describe: bool, args: Value) -> Result<Value> {
        let admission = self
            .admission
            .clone()
            .try_acquire_owned()
            .context("budget_exceeded: search queue full")?;
        let job = async {
            let permit = self.execution.clone().acquire_owned().await?;
            let c = self.lake.db.connect()?;
            let mut interrupt = Interrupt(Some(c.interrupt_handle()));
            let app = self.clone();
            let result = tokio::task::spawn_blocking(move || {
                let _keep = (admission, permit);
                if describe {
                    app.contract.describe(&app.lake, &c, &args)
                } else {
                    engine::search(&app.lake, &c, &app.contract.parse(&args, &app.lake)?)
                }
            })
            .await?;
            interrupt.0 = None;
            result
        };
        tokio::time::timeout(Duration::from_secs(5), job)
            .await
            .context("timeout: search exceeded deadline")?
    }
}

impl ServerHandler for App {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
          .with_server_info(Implementation::new("tf-lake-rust",env!("CARGO_PKG_VERSION")))
          .with_instructions("Discover corpora, the pinned version, section levels and fields before searching. Slots differ by corpus (Macula Hebrew morphemes, Macula Greek words); in Macula use role=v when a verbal predicate is required.")
    }
    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let tool = |name: &'static str, description: &'static str, key: &str| {
            Tool::new(
                name,
                description,
                self.contract.spec[key]
                    .as_object()
                    .expect("generated tool schema")
                    .clone(),
            )
            .with_annotations(
                ToolAnnotations::new()
                    .read_only(true)
                    .destructive(false)
                    .idempotent(true)
                    .open_world(false),
            )
        };
        Ok(ListToolsResult::with_all_items(vec![
            tool(
                "syntax_describe",
                "List local Text-Fabric corpora with licence and slot type, or supply corpus, type and field for their values.",
                "describe",
            ),
            tool(
                "syntax_search",
                "Search one release. contains is exact membership, parent_of is a direct group edge where the corpus declares one, edge is directed (Macula subjref). No implicit ordering. Also ne/regex filters, slot boundary and disjointness relations, and feature comparisons across two variables. Scope by section levels. Count bindings, units or verses (lowest section level) of a named variable.",
                "search",
            ),
        ]))
    }
    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let describe = match req.name.as_ref() {
            "syntax_describe" => true,
            "syntax_search" => false,
            _ => return Err(ErrorData::invalid_params("Unknown tool", None)),
        };
        let result = tokio::select! {
            v=self.execute(describe,Value::Object(req.arguments.unwrap_or_default()))=>v,
            _=ctx.ct.cancelled()=>Err(anyhow::anyhow!("cancelled: request cancelled"))
        };
        Ok(match result {
            Ok(data) => CallToolResult::structured(data),
            Err(error) => {
                let detail = error.to_string();
                let (code, message) = match detail.split_once(": ") {
                    Some((
                        code @ ("invalid_pattern"
                        | "version_unavailable"
                        | "budget_exceeded"
                        | "unsupported_feature"
                        | "cancelled"
                        | "timeout"),
                        message,
                    )) => (code, message),
                    _ => {
                        eprintln!("{error:#}");
                        ("execution_error", "Search failed. See server stderr.")
                    }
                };
                CallToolResult::structured_error(json!({"code":code,"message":message}))
            }
        }
        .into())
    }
}
pub async fn serve(app: App) -> Result<()> {
    let service = app.serve(rmcp::transport::stdio()).await?;
    if let Err(e) = service.waiting().await {
        bail!("MCP server stopped: {e}");
    }
    Ok(())
}
