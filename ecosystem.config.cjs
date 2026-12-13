module.exports = {
  apps: [
    {
      name: "agy-watcher",
      script: "/home/ashit/.bun/bin/bun",
      args: "run scripts/watcher.ts",
      cwd: "/home/ashit/projects/agy-swing",
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      out_file: "/home/ashit/projects/agy-swing/logs/watcher-out.log",
      error_file: "/home/ashit/projects/agy-swing/logs/watcher-err.log",
      merge_logs: true,
      time: true,
    },
    {
      name: "agy-eod",
      script: "/home/ashit/.bun/bin/bun",
      args: "run scripts/eod_pipeline.ts",
      cwd: "/home/ashit/projects/agy-swing",
      autorestart: false,
      cron_restart: "45 15 * * 1-5",
      out_file: "/home/ashit/projects/agy-swing/logs/eod-out.log",
      error_file: "/home/ashit/projects/agy-swing/logs/eod-err.log",
      merge_logs: true,
      time: true,
    },
  ],
};
