import unittest
from datetime import datetime,timedelta
from pathlib import Path
import runpy

payload=runpy.run_path(str(Path(__file__).resolve().parent.parent/'server'/'weeklyEvidence.py'))
read=payload['pyxis_open_task_context']
today=datetime.now(payload['RECIFE']).date()
def date(n):return (today-timedelta(days=n)).isoformat()
class Context(unittest.TestCase):
    def test_open_only_sorted_without_record_contents(self):
        values={'tasks':[{'id':1,'title':' Tarefa sensível  A ','description':'must not be returned','r':2,'date':date(4)},
                         {'id':2,'title':'Maior peso','r':9,'date':date(2)},
                         {'id':3,'title':'Feita','r':10,'date':date(1)},
                         {'id':4,'title':'Fechada','r':10,'date':date(2)},
                         {'id':5,'title':'Hoje','r':10,'date':date(0)},
                         {'id':6,'title':'Sem prazo','r':10,'date':'impossible'}],
                'done':[3],'occurrences':{'4':{'closed':True}}}
        rows=read([1,2,3,4,5,6],lambda key:{'value':values[key]})
        self.assertEqual([t['task_id'] for t in rows],[2,1])
        self.assertEqual(rows[1]['title'],'Tarefa sensível A')
        self.assertNotIn('description',rows[1])
if __name__=='__main__':unittest.main()
