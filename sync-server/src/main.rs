mod access;
mod app_state;
mod config;
mod consts;
mod errors;
mod healthcheck;
mod presence;
mod protocol;
mod server;
mod shutdown;
mod storage;
mod utils;
mod vault;

use std::{fmt, io::IsTerminal, path::PathBuf, process::ExitCode};

use anyhow::{Context as _, Result};
use clap::{Parser, ValueEnum};
use tracing::info;
use tracing_subscriber::{
    EnvFilter, filter::LevelFilter, fmt::format, layer::SubscriberExt, util::SubscriberInitExt,
};

use crate::{config::Config, consts::DEFAULT_CONFIG_PATH, server::create_server};

#[derive(Parser, Debug)]
#[command(version, about, long_about = None)]
struct Args {
    #[arg(index = 1, env = "VAULT_LINK_CONFIG", default_value = DEFAULT_CONFIG_PATH)]
    config_path: PathBuf,

    #[arg(
        long,
        value_name = "WHEN",
        default_value_t = ColorWhen::Auto,
        default_missing_value = "always",
        num_args = 0..=1,
        value_enum
    )]
    color: ColorWhen,

    /// Probe the configured server's health endpoint and exit 0 if healthy.
    #[arg(long)]
    healthcheck: bool,
}

#[derive(ValueEnum, Copy, Clone, Debug, PartialEq, Eq)]
enum ColorWhen {
    Always,
    Auto,
    Never,
}

impl ColorWhen {
    fn use_colors(self) -> bool {
        match self {
            Self::Always => true,
            Self::Auto => {
                std::env::var_os("NO_COLOR").is_none_or(|v| v.is_empty())
                    && std::io::stderr().is_terminal()
            }
            Self::Never => false,
        }
    }
}

impl fmt::Display for ColorWhen {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.to_possible_value()
            .expect("no values are skipped")
            .get_name()
            .fmt(f)
    }
}

fn main() -> ExitCode {
    let args = Args::parse();
    let result = if args.healthcheck {
        healthcheck::run(&args.config_path)
    } else {
        tokio::runtime::Runtime::new()
            .context("Failed to start async runtime")
            .and_then(|runtime| runtime.block_on(run(args)))
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Error: {error:#}");
            ExitCode::FAILURE
        }
    }
}

async fn run(args: Args) -> Result<()> {
    set_up_logging(args.color)?;

    let (config, created) =
        Config::load_or_create(&args.config_path).context("Failed to load config")?;

    if created {
        info!("Created configuration at {}", args.config_path.display());
    } else {
        info!("Loaded configuration from {}", args.config_path.display());
    }

    info!(
        "Starting VaultLink server version {}",
        env!("CARGO_PKG_VERSION")
    );
    create_server(config)
        .await
        .context("Failed to start server")
}

fn set_up_logging(color: ColorWhen) -> Result<()> {
    let env_filter = EnvFilter::builder()
        .with_default_directive(LevelFilter::INFO.into())
        .from_env()
        .context("Invalid RUST_LOG filter")?;
    let is_debug_mode = env_filter
        .max_level_hint()
        .is_some_and(|level| level >= tracing::Level::DEBUG);

    let format = format()
        .with_target(is_debug_mode)
        .with_line_number(is_debug_mode)
        .compact();

    tracing_subscriber::registry()
        .with(env_filter)
        .with(
            tracing_subscriber::fmt::layer()
                .with_ansi(color.use_colors())
                .with_writer(std::io::stderr)
                .event_format(format),
        )
        .try_init()
        .context("Failed to initialise tracing")
}
