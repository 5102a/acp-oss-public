"""Compatibility CLI for ACP's guide-based H3 AST checker (not vendor code)."""
import argparse
import json
import sys
from pathlib import Path

from h3_prompt_syntax import H3ASTParser, H3ASTValidator, grammar_catalog, validate_prompt


def main():
    parser=argparse.ArgumentParser(description="ACP H3 AST检查：官方指南语法、建议与媒体验收分别报告")
    parser.add_argument("filepath",nargs="?")
    parser.add_argument("--text")
    parser.add_argument("--json",action="store_true")
    parser.add_argument("--ast",action="store_true",help="返回完整AST，不截断子节点")
    parser.add_argument("--grammar",action="store_true",help="返回语法/使用场景目录")
    parser.add_argument("--duration",type=float)
    parser.add_argument("--reference-counts",help='实际启用素材数量JSON，例如 {"Picture":2,"Video":1,"Audio":1}')
    parser.add_argument("--language-policy",choices=("review","official_en"),default="review")
    parser.add_argument("--prompt-format",choices=("standard","natural_language"),default="standard")
    parser.add_argument("--source-dialogues",help="源台词JSON数组，核对词语/语言保真")
    parser.add_argument("--strict",action="store_true",help="用户选择将建议也视为失败；默认不阻断建议")
    args=parser.parse_args()
    try:
        if args.grammar:result=grammar_catalog()
        else:
            text=args.text if args.text is not None else Path(args.filepath).read_text(encoding="utf-8-sig") if args.filepath else sys.stdin.read()
            result=validate_prompt(text,duration_seconds=args.duration,
                reference_counts=json.loads(args.reference_counts) if args.reference_counts is not None else None,
                include_ast=args.ast,language_policy=args.language_policy,prompt_format=args.prompt_format,
                source_dialogues=json.loads(args.source_dialogues) if args.source_dialogues is not None else None)
            if args.strict and result["warnings"]:result["passed"]=False;result["strict_advice_failure"]=True
        print(json.dumps(result,ensure_ascii=False,indent=2))
        return 0 if result.get("passed",True) else 1
    except (OSError,ValueError) as error:
        print(json.dumps({"passed":False,"error_count":1,"errors":[{"code":"CHECKER_INPUT_ERROR","message":str(error)}]},ensure_ascii=False))
        return 2


if __name__=="__main__":sys.exit(main())
