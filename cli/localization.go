package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"os"
	"strings"
)

//go:embed locales/*.json catalogue*.json
var languageFiles embed.FS

var language = "zh"
var languageTag string
var messages map[string]string

func initLanguage(args []string) {
	var registry map[string]struct{ Tag string }
	readResource("locales/languages.json", &registry)
	var requested string
	for _, name := range []string{"INSPIRATION_LANG", "LC_ALL", "LC_MESSAGES", "LANG"} {
		if requested = os.Getenv(name); requested != "" {
			break
		}
	}
	for i, arg := range args {
		if arg == "--lang" && i+1 < len(args) {
			requested = args[i+1]
		}
	}
	tag := strings.ReplaceAll(strings.SplitN(requested, ".", 2)[0], "_", "-")
	language = "zh"
match:
	for tag != "" {
		for id := range registry {
			if strings.EqualFold(id, tag) {
				language = id
				break match
			}
		}
		i := strings.LastIndex(tag, "-")
		if i < 0 {
			break
		}
		tag = tag[:i]
	}
	languageTag = registry[language].Tag
	readResource("locales/"+language+".json", &messages)
}

func readResource(name string, dest any) {
	data, err := languageFiles.ReadFile(name)
	if err == nil {
		err = json.Unmarshal(data, dest)
	}
	if err != nil {
		panic(fmt.Sprintf("invalid embedded resource %s: %v", name, err))
	}
}

func tr(key string) string { return messages[key] }

func offlineCatalogue() ([]byte, error) {
	name := "catalogue.json"
	if language != "zh" {
		name = "catalogue." + language + ".json"
	}
	return languageFiles.ReadFile(name)
}
