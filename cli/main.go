package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
)

const defaultSite = "https://coinisi.com"
const version = "0.1.0"

var uuidPattern = regexp.MustCompile("(?i)^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")
var slugPattern = regexp.MustCompile("^[a-z0-9]+(-[a-z0-9]+)*$")

type options struct {
	site, endpoint string
	asJSON         bool
}

func parseOptions(args []string) (options, []string, error) {
	opts := options{site: os.Getenv("INSPIRATION_URL")}
	var rest []string
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--site", "--endpoint":
			flagName := args[i]
			if i+1 >= len(args) || args[i+1] == "" || strings.HasPrefix(args[i+1], "--") {
				return opts, nil, fmt.Errorf(tr("urlRequired"), flagName)
			}
			i++
			if flagName == "--site" {
				opts.site = args[i]
			} else {
				opts.endpoint = args[i]
			}
		case "--lang":
			if i+1 >= len(args) || strings.HasPrefix(args[i+1], "--") || args[i+1] == "" {
				return opts, nil, errors.New(tr("languageRequired"))
			}
			i++
		case "--json":
			opts.asJSON = true
		default:
			rest = append(rest, args[i])
		}
	}
	if opts.site != "" {
		site, err := siteOrigin(opts.site)
		if err != nil {
			return opts, nil, err
		}
		opts.site = site
	}
	return opts, rest, nil
}

func printJSON(raw json.RawMessage) error {
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, raw, "", "  "); err != nil {
		return err
	}
	_, err := fmt.Fprintln(os.Stdout, pretty.String())
	return err
}

func methods(opts options, args []string) error {
	if len(args) > 1 || (len(args) == 1 && !slugPattern.MatchString(args[0])) {
		return errors.New(tr("methodsUsage"))
	}
	catalogue, err := offlineCatalogue()
	if err != nil {
		return err
	}
	data := json.RawMessage(catalogue)
	if opts.site != "" {
		target := opts.site + "/api/v1/creative-methods"
		if len(args) == 1 {
			target += "/" + args[0]
		}
		if err := fetchJSON("GET", target, "", "", nil, &data); err != nil {
			return err
		}
		if len(args) == 1 {
			return printJSON(data)
		}
	}
	var entries []json.RawMessage
	if err := json.Unmarshal(data, &entries); err != nil {
		return err
	}
	if len(args) == 0 && opts.asJSON {
		return printJSON(data)
	}
	for _, entry := range entries {
		var item struct{ ID, Name string }
		if err := json.Unmarshal(entry, &item); err != nil {
			return err
		}
		if len(args) == 0 {
			fmt.Printf("%-20s %s\n", item.ID, item.Name)
		} else if item.ID == args[0] {
			return printJSON(entry)
		}
	}
	if len(args) > 0 {
		return fmt.Errorf(tr("methodMissing"), args[0])
	}
	return nil
}

func flags(command string) *flag.FlagSet {
	f := flag.NewFlagSet(command, flag.ContinueOnError)
	f.SetOutput(io.Discard)
	return f
}

func execute(opts options, command string, args []string) error {
	switch command {
	case "version", "--version":
		fmt.Println("Inspiration CLI", version)
		return nil
	case "help", "--help", "-h":
		fmt.Print(tr("usage"))
		return nil
	case "methods":
		return methods(opts, args)
	case "login":
		f := flags(command)
		project := f.String("project", "", tr("projectId"))
		manual := f.Bool("no-browser", false, tr("manualBrowser"))
		if err := f.Parse(args); err != nil {
			return err
		}
		if f.NArg() != 0 || (*project != "" && !uuidPattern.MatchString(*project)) {
			return errors.New(tr("loginUsage"))
		}
		return login(opts.site, *project, *manual)
	case "logout":
		if len(args) != 0 {
			return errors.New(tr("logoutUsage"))
		}
		return logout(opts.site)
	case "projects", "use":
		if (command == "projects" && len(args) != 0) || (command == "use" && (len(args) != 1 || !uuidPattern.MatchString(args[0]))) {
			return errors.New(tr("projectsUsage"))
		}
		s, err := projectSession(opts)
		if err != nil {
			return err
		}
		if command == "projects" {
			result, err := s.call("list_projects", map[string]any{})
			if err != nil {
				return err
			}
			return printJSON(result)
		}
		if s.Refresh == "" {
			return errors.New(tr("accountLoginRequired"))
		}
		s.Project = args[0]
		result, err := s.call("check_connection", map[string]any{})
		if err != nil {
			return err
		}
		err = withSessionLock(func() error {
			current, e := loadSession()
			if e != nil {
				return e
			}
			if current.Token != s.Token {
				return errors.New(tr("connectionFailed"))
			}
			current.Project = s.Project
			return saveSession(current)
		})
		if err != nil {
			return err
		}
		return printJSON(result)
	case "check", "overview", "tools", "search", "call", "run":
		name, values, err := toolArguments(command, args)
		if err != nil {
			return err
		}
		s, err := projectSession(opts)
		if err != nil {
			return err
		}
		result, err := s.call(name, values)
		if err != nil {
			return err
		}
		return printJSON(result)
	default:
		return fmt.Errorf(tr("unknownCommand"), command)
	}
}

// Keep a double-clicked terminal open. Piped callers receive ordinary help and exit.
func welcome(opts options) {
	input := bufio.NewScanner(os.Stdin)
	fmt.Println("Inspiration CLI")
	commands := map[string]string{"1": "methods", "2": "login", "3": "check", "4": "help"}
	for {
		fmt.Print(tr("welcome"))
		if !input.Scan() {
			return
		}
		choice := strings.TrimSpace(input.Text())
		if choice == "0" || choice == "" {
			return
		}
		cmd, ok := commands[choice]
		if !ok {
			continue
		}
		choiceOpts := opts
		if cmd == "login" && opts.site == "" {
			previous, _ := loadSession()
			fmt.Printf(tr("sitePrompt"), loginSite(previous))
			if !input.Scan() {
				return
			}
			if typed := strings.TrimSpace(input.Text()); typed != "" {
				site, err := siteOrigin(typed)
				if err != nil {
					fmt.Fprintln(os.Stderr, err)
					continue
				}
				choiceOpts.site = site
			}
		}
		if err := execute(choiceOpts, cmd, nil); err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
	}
}

func main() {
	initLanguage(os.Args[1:])
	opts, args, err := parseOptions(os.Args[1:])
	if err == nil && len(args) == 0 {
		if stat, e := os.Stdin.Stat(); e == nil && stat.Mode()&os.ModeCharDevice != 0 {
			welcome(opts)
		} else {
			fmt.Print(tr("usage"))
		}
		return
	}
	if err == nil {
		err = execute(opts, args[0], args[1:])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "Inspiration CLI:", err)
		os.Exit(1)
	}
}
