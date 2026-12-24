//! `nightherd-botd`: the bot daemon, and the command line that talks to it.

use std::process;

mod cli;

fn main() {
    process::exit(cli::main(std::env::args().skip(1).collect()));
}
