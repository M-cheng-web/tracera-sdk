package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"path/filepath"

	traceraagent "github.com/M-cheng-web/tracera-sdk/agent/system"
	"github.com/M-cheng-web/tracera-sdk/agent/system/agent"
	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/health"
	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/utils"
	"github.com/spf13/pflag"
)

func parseCommand() (bool, string) {
	subcommand := ""
	if len(os.Args) > 1 {
		subcommand = os.Args[1]
	}
	switch subcommand {
	case "health":
		if err := health.Check(); err != nil {
			log.Fatal(err)
		}
		fmt.Print("ok")
		return true, ""
	case "fingerprint":
		handleFingerprint()
		return true, ""
	case "profile":
		handleProfileCommand()
		return true, ""
	}

	version := pflag.BoolP("version", "v", false, "Show version information")
	help := pflag.BoolP("help", "h", false, "Show this help message")
	profilePath := pflag.String("profile", "", "Path to the system-specific Agent connection profile")
	pflag.Usage = func() {
		fmt.Printf("Usage: %s --profile /path/to/tracera-agent-profile.json\n", os.Args[0])
		pflag.PrintDefaults()
	}
	if err := pflag.CommandLine.Parse(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
	if *version {
		fmt.Println("tracera-agent", traceraagent.Version)
		return true, ""
	}
	if *help || subcommand == "help" {
		pflag.Usage()
		return true, ""
	}
	return false, *profilePath
}

func handleProfileCommand() {
	if len(os.Args) >= 3 && os.Args[2] == "validate" {
		if len(os.Args) != 4 {
			log.Fatal("usage: tracera-agent profile validate <profile.json>")
		}
		if _, err := agent.LoadConnectionProfile(os.Args[3]); err != nil {
			log.Fatal(err)
		}
		fmt.Print("ok")
		return
	}
	if len(os.Args) >= 3 && os.Args[2] == "create" {
		flags := pflag.NewFlagSet("profile create", pflag.ContinueOnError)
		serverURL := flags.String("server-url", "", "Tracera server origin")
		accessKeyStdin := flags.Bool("access-key-stdin", false, "Read system access key from stdin (prevents CLI argv leakage)")
		accessKeyFile := flags.String("access-key-file", "", "Read system access key from a mode-0600 secret file")
		allowInsecureHttp := flags.Bool("allow-insecure-http", false, "Allow HTTP/WS only for private/loopback networks (persisted in profile.json)")
		caCertFile := flags.String("ca-cert", "", "Absolute path to customer PEM CA certificate bundle")
		proxyURL := flags.String("proxy-url", "", "Explicit proxy URL (http/https/socks5); ambient proxy env vars are ignored")
		output := flags.String("output", "", "Absolute private profile output path")
		if err := flags.Parse(os.Args[3:]); err != nil {
			log.Fatal(err)
		}
		if *accessKeyStdin && *accessKeyFile != "" {
			log.Fatal("use only one of --access-key-stdin or --access-key-file")
		}
		var (
			accessKey string
			err       error
		)
		switch {
		case *accessKeyStdin:
			accessKey, err = agent.ReadAccessKeyFromReader(os.Stdin)
		case *accessKeyFile != "":
			accessKey, err = agent.ReadAccessKeyFromFile(*accessKeyFile)
		default:
			log.Fatal("system access key must be supplied via --access-key-stdin or --access-key-file (never CLI argv)")
		}
		if err != nil {
			log.Fatal(err)
		}
		profile, err := agent.BootstrapConnectionProfileWithOptions(context.Background(), nil, *serverURL, accessKey, agent.BootstrapOptions{
			AllowInsecureHttp: *allowInsecureHttp,
			CACertFile:        *caCertFile,
			ProxyURL:          *proxyURL,
		})
		if err != nil {
			log.Fatal(err)
		}
		if err := agent.WriteConnectionProfile(*output, profile); err != nil {
			log.Fatal(err)
		}
		fmt.Print("ok")
		return
	}
	log.Fatal("usage: tracera-agent profile <validate <profile.json>|create --server-url <url> (--access-key-stdin|--access-key-file <path>) [--allow-insecure-http] [--ca-cert <path>] [--proxy-url <url>] --output <absolute-path>>")
}

func handleFingerprint() {
	subcommand := "view"
	if len(os.Args) > 2 {
		subcommand = os.Args[2]
	}
	dataDir := utils.DefaultDataDir()
	if !filepath.IsAbs(dataDir) {
		log.Fatal("TRACERA_AGENT_DATA_DIR must be an absolute directory")
	}
	switch subcommand {
	case "view":
		fingerprint, err := agent.ReadFingerprint(dataDir)
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(fingerprint)
	default:
		log.Fatalf("unknown fingerprint command %q", subcommand)
	}
}

func main() {
	handled, profilePath := parseCommand()
	if handled {
		return
	}
	profile, err := agent.LoadConnectionProfile(profilePath)
	if err != nil {
		log.Fatal(err)
	}
	instance, err := agent.NewAgentForProfile(profile)
	if err != nil {
		log.Fatal("create Agent: ", err)
	}
	if err := instance.Start(); err != nil {
		log.Fatal("start Agent: ", err)
	}
}
