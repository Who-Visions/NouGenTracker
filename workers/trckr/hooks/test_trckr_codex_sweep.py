import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import trckr_codex_sweep as codex
import trckr_daily_coverage as audit
import trckr_nightly_sweep as sweep

START = codex.timestamp('2026-12-29T05:00:00Z')
END = codex.timestamp('2026-12-30T05:00:00Z')
LANE = 'blade1tb-codex'


def usage(i=1000, c=900, o=100, r=40):
    return dict(input_tokens=i, cached_input_tokens=c, cache_write_input_tokens=0,
                output_tokens=o, reasoning_output_tokens=r, total_tokens=i+o)


def event(total, last, at='2026-12-29T10:00:00Z'):
    return {'type':'event_msg','timestamp':at,'payload':{'type':'token_count','info':{
        'total_token_usage':total,'last_token_usage':last,'last_usage_includes_reasoning':True}}}


def prefix():
    return [{'type':'session_meta','payload':{'id':'session-1','model_provider':'openai','base_instructions':'PRIVATE'}},
            {'type':'turn_context','payload':{'turn_id':'turn-1','model':'gpt-6.2-sol','cwd':'PRIVATE'}}]


def lines(rows):
    return [json.dumps(x) for x in rows]


def read(rows):
    return codex.rollout(lines(prefix()+rows), LANE, START, END)


class CodexSweep(unittest.TestCase):
    def test_subtotals_and_duplicate_snapshot(self):
        a,b=usage(),usage(2000,1800,200,80)
        events=[event(a,a),event(a,a),event(b,a,'2026-12-29T10:00:01Z')]
        rows,gaps=read(events)
        self.assertFalse(gaps);self.assertEqual(len(rows),2)
        self.assertEqual((rows[0]['input_tokens'],rows[0]['cache_read_tokens'],rows[0]['output_tokens'],rows[0]['reasoning_tokens']),(100,900,100,40))
        self.assertNotEqual(rows[0]['request_id'],rows[1]['request_id'])
        self.assertNotIn('PRIVATE',json.dumps(rows));self.assertEqual(rows,read(events)[0])

    def test_resumed_or_multi_call_delta_never_invented(self):
        a,b,c=usage(),usage(2000,1800,200,80),usage(4000,3600,400,160)
        rows,gaps=read([event(b,a),event(c,a)])
        self.assertFalse(rows);self.assertEqual(gaps['unmeasured_increment'],2)

    def test_outside_window_baseline_and_model_switch(self):
        a,b=usage(),usage(2000,1800,200,80)
        rows,gaps=read([event(a,a,'2026-12-29T04:59:59Z'),{'type':'turn_context','payload':{'turn_id':'turn-2','model':'gpt-6-test'}},event(b,a)])
        self.assertEqual(len(rows),1);self.assertEqual(rows[0]['model'],'gpt-6-test');self.assertFalse(gaps)

    def test_invalid_subtotals_and_missing_model(self):
        a=usage(c=1001);self.assertTrue(read([event(a,a)])[1])
        rows,gaps=codex.rollout(lines([prefix()[0],event(usage(),usage())]),LANE,START,END)
        self.assertFalse(rows);self.assertTrue(gaps)

    def test_source_missing_never_zero(self):
        with tempfile.TemporaryDirectory() as td:
            self.assertEqual(codex.collect(Path(td)/'missing',LANE,START,END),([],{'source_unavailable':1},0))

    def test_duplicate_files_and_conflicts(self):
        with tempfile.TemporaryDirectory() as td:
            p=Path(td);a=usage()
            for f in ('rollout-a.jsonl','rollout-b.jsonl'):
                (p/f).write_text('\n'.join(lines(prefix()+[event(a,a)])))
            rows,gaps,files=codex.collect(p,LANE,START,END)
            self.assertEqual((len(rows),gaps,files),(1,{},2))
            (p/'rollout-b.jsonl').write_text('\n'.join(lines(prefix()+[event(a,a,'2026-12-29T11:00:00Z')])))
            rows,gaps,_=codex.collect(p,LANE,START,END)
            self.assertFalse(rows);self.assertEqual(gaps['conflicting_receipt'],1)

    def test_exact_ack_and_fail_closed(self):
        rows,_=read([event(usage(),usage())]);rid=rows[0]['request_id']
        for body,expected in [({'turns':[{'request_id':rid,'ok':True}]},True),({'ok':True},False),({'turns':[{'request_id':'foreign','ok':True}]},False)]:
            with patch('urllib.request.build_opener') as opener:
                opener.return_value.open.return_value.__enter__.return_value=io.BytesIO(json.dumps(body).encode())
                ok,bad=codex.send(rows,'fixture')
                self.assertEqual(rid in ok,expected);self.assertEqual(rid in bad,not expected)

    def test_nightly_cli_dry_run_and_cutover(self):
        with tempfile.TemporaryDirectory() as td:
            p=Path(td);(p/'rollout-a.jsonl').write_text('\n'.join(lines(prefix()+[event(usage(),usage())])))
            args=['--projects',str(p),'--codex-sessions',str(p),'--codex-lane',LANE,'--now','2026-12-29T23:59:59-05:00']
            with patch.object(codex,'send') as sender,patch.object(sweep,'load_key',return_value='test'):
                self.assertEqual(sweep.main(args+['--dry-run']),0);sender.assert_not_called()
                with self.assertRaises(SystemExit) as cm:sweep.main(args)
                self.assertEqual(cm.exception.code,2);sender.assert_not_called()
                sender.return_value=({'id'},set())
                self.assertEqual(sweep.main(args+['--codex-not-before','2026-12-29T05:00:00Z']),0)
                self.assertEqual(len(sender.call_args.args[0]),1)


class Coverage(unittest.TestCase):
    def setUp(self):
        self.daily={'machine':'blade1tb','date':'2026-12-29','partial':False,'sources':{'OpenAI Codex':{'input_tokens':100,'cache_read':900,'cache_creation':0,'output_tokens':60,'reasoning':40}}}
        self.usage={'group_by':'lane','since':START.isoformat(),'until':END.isoformat(),'rows':[]}

    def test_missing_lane_and_unknown_source(self):
        self.assertEqual(audit.reconcile(self.daily,self.usage,LANE,'OpenAI Codex')['status'],'central_lane_missing')
        self.daily['sources']={}
        self.assertEqual(audit.reconcile(self.daily,self.usage,LANE,'OpenAI Codex')['status'],'local_source_unknown')

    def test_match_and_mismatch(self):
        self.usage['rows']=[{'key':LANE,'input':100,'cache_read':900,'cache_write':0,'output':100,'estimated_turns':0,'unknown_turns':0,'unpriced':0}]
        result=audit.reconcile(self.daily,self.usage,LANE,'OpenAI Codex')
        self.assertEqual(result['status'],'aggregate_match');self.assertFalse(result['request_id_parity'])
        self.usage['rows'][0]['cache_read']=0
        self.assertEqual(audit.reconcile(self.daily,self.usage,LANE,'OpenAI Codex')['status'],'aggregate_mismatch')
        self.usage['rows'][0].update(cache_read=900, unknown_turns=1, unknown_fields={'provider_request_id':1}, unpriced=1)
        identity=audit.reconcile(self.daily,self.usage,LANE,'OpenAI Codex')
        self.assertEqual(identity['status'],'aggregate_match');self.assertEqual(identity['unpriced_turns'],1)
        self.usage['rows'][0]['estimated_turns']=1
        self.assertEqual(audit.reconcile(self.daily,self.usage,LANE,'OpenAI Codex')['status'],'central_uncertain')

    def test_partial_or_wrong_window_refused(self):
        self.daily['partial']=True
        with self.assertRaises(ValueError):audit.reconcile(self.daily,self.usage,LANE,'OpenAI Codex')
        self.daily['partial']=False;self.usage['until']='2026-12-30T04:00:00Z'
        with self.assertRaises(ValueError):audit.reconcile(self.daily,self.usage,LANE,'OpenAI Codex')
