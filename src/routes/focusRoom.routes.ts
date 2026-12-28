import { Router } from 'express';
import {
  createFocusRoom,
  getFocusRoom,
  joinFocusRoom,
  startFocusRoom,
  leaveFocusRoom,
  completeFocusRoom,
} from '../controllers/focusRoom.controller';

const router = Router();

router.post('/create', createFocusRoom);
router.post('/join', joinFocusRoom);
router.post('/start', startFocusRoom);
router.post('/leave', leaveFocusRoom);
router.post('/complete', completeFocusRoom);
router.get('/:code', getFocusRoom);

export default router;
