package main

import (
	"bufio"
	"bytes"
	_ "embed"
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

//go:embed catalogue.json
var catalogue []byte

const usage = `Inspiration CLI

  inspiration methods [方法编号]         查看随程序提供的创作方法和步骤
  inspiration login [--project 项目编号]  在浏览器中选择并授权项目
  inspiration check                     确认当前项目和连接状态
  inspiration overview                  读取项目中的分镜、角色和剧本
  inspiration search "画面描述" [--mode annotated|semantic]
  inspiration tools                     查看可用工具及参数
  inspiration call 工具名 --args-file 参数.json [--request-key UUID]
  inspiration run 运行编号               查看提议和执行状态
  inspiration logout                    退出并撤销这台设备的授权

  --site 站点地址    使用指定站点。methods 会读取该站点的最新目录
  --json            以 JSON 列出方法，项目命令始终输出 JSON
  --version         查看当前程序版本
  login --no-browser 在终端显示授权链接，在同一台设备的浏览器中打开
`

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
				return opts, nil, fmt.Errorf("%s 需要地址", flagName)
			}
			i++
			if flagName == "--site" {
				opts.site = args[i]
			} else {
				opts.endpoint = args[i]
			}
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
		return errors.New("用法：inspiration methods [方法编号]")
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
		return fmt.Errorf("找不到创作方法 %q，可运行 methods 查看目录", args[0])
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
		fmt.Print(usage)
		return nil
	case "methods":
		return methods(opts, args)
	case "login":
		f := flags(command)
		project := f.String("project", "", "项目编号")
		manual := f.Bool("no-browser", false, "手动打开授权链接")
		if err := f.Parse(args); err != nil {
			return err
		}
		if f.NArg() != 0 || (*project != "" && !uuidPattern.MatchString(*project)) {
			return errors.New("用法：inspiration login [--project 项目编号] [--no-browser]")
		}
		return login(opts.site, *project, *manual)
	case "logout":
		if len(args) != 0 {
			return errors.New("用法：inspiration logout")
		}
		return logout(opts.site)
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
		return fmt.Errorf("未知命令 %q，运行 inspiration --help 查看用法", command)
	}
}

// Keep a double-clicked terminal open. Piped callers receive ordinary help and exit.
func welcome(opts options) {
	input := bufio.NewScanner(os.Stdin)
	fmt.Println("Inspiration CLI")
	commands := map[string]string{"1": "methods", "2": "login", "3": "check", "4": "help"}
	for {
		fmt.Print("\n1  浏览创作方法    2  登录项目    3  查看当前项目    4  命令帮助    0  退出\n请选择：")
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
			fmt.Printf("项目站点（回车使用 %s，或输入其他站点地址）：", loginSite(previous))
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
	opts, args, err := parseOptions(os.Args[1:])
	if err == nil && len(args) == 0 {
		if stat, e := os.Stdin.Stat(); e == nil && stat.Mode()&os.ModeCharDevice != 0 {
			welcome(opts)
		} else {
			fmt.Print(usage)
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
